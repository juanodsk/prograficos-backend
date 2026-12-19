import { prisma } from "../config/db.js";
import { deleteObject } from "../config/r2.js";
import { buildActiveWhere, normalizeIsActive } from "../utils/active.js";
import {
  buildInsensitiveContains,
  buildPaginationMeta,
  parsePagination,
  parseSort,
} from "../utils/pagination.js";
import { parseTroquelSearchTerm } from "../utils/troquel.js";
import { HttpError } from "../utils/httpError.js";
import {
  attachTroquelImages,
  listTroquelImages,
  removeTroquelImage,
} from "../services/troquelImage.service.js";

const parseTroquelId = (id) => parseInt(id, 10);

const knownSizes = ["SMALL", "MEDIUM", "LARGE", "EXTRA_LARGE", "EXTERNAL"];

// La línea de servicio a la que pertenece el troquel (Offset / Cartón...).
// Un troquel pertenece a UNA sola línea.
const parseServiceLineId = (value) => {
  const id = Number.parseInt(value, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const serviceLineExists = (id) =>
  prisma.serviceLine.findUnique({ where: { id }, select: { id: true } });
const troquelCodePattern = /^(?=.*[A-Za-z0-9])[A-Za-z0-9_]+$/;
const duplicateCodeMessage =
  "El código del troquel ya está siendo utilizado para ese tamaño";

const validateTroquelCode = (code) => {
  if (!code) return "El código del troquel es obligatorio";

  if (!troquelCodePattern.test(code)) {
    return "El código del troquel solo puede contener letras, números y raya al piso";
  }

  return null;
};

// Sufijo opcional para distinguir dos troqueles de un mismo producto (M93A/M93B).
const VALID_SUFFIXES = ["A", "B", "C", "D"];

// Devuelve { value } con el sufijo normalizado (null o A-D), o { error }.
const normalizeSuffix = (rawSuffix) => {
  if (rawSuffix == null || rawSuffix === "") return { value: null };
  const value = String(rawSuffix).trim().toUpperCase();
  if (!VALID_SUFFIXES.includes(value)) {
    return { error: "El sufijo debe ser A, B, C o D" };
  }
  return { value };
};

const findTroquelBySizeAndCode = ({ code, size, suffix = null, excludeId = null }) =>
  prisma.troqueles.findFirst({
    where: {
      code: {
        equals: code,
        mode: "insensitive",
      },
      size,
      suffix,
      deleted_at: null,
      ...(excludeId != null ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  });

// Separa un término de código en número + sufijo opcional: "93A" -> { number: "93", suffix: "A" }.
const splitCodeAndSuffix = (value) => {
  const normalized = String(value || "")
    .trim()
    .toUpperCase();
  const match = normalized.match(/^(\d+)([A-D])$/);
  if (match) return { number: match[1], suffix: match[2] };
  return { number: normalized, suffix: null };
};

const buildTroquelSearchWhere = (rawSearch) => {
  const search = rawSearch?.trim();

  if (!search) {
    return {};
  }

  const numericSearch = Number.parseInt(search, 10);
  const matchedSizes = knownSizes.filter((size) =>
    size.toLowerCase().includes(search.toLowerCase()),
  );
  const parsedTroquelCode = parseTroquelSearchTerm(search);

  // 1) Solo tamaño: "M", "XL", "Mediano"...
  if (parsedTroquelCode?.size && !parsedTroquelCode.code) {
    return { size: parsedTroquelCode.size };
  }

  // 2) Tamaño + código (con o sin sufijo): "M93", "M93A".
  if (parsedTroquelCode?.size && parsedTroquelCode.code) {
    const { number, suffix } = splitCodeAndSuffix(parsedTroquelCode.code);
    if (/^\d+$/.test(number)) {
      return {
        AND: [
          { size: parsedTroquelCode.size },
          { code: buildInsensitiveContains(number) },
          ...(suffix ? [{ suffix }] : []),
        ],
      };
    }
    return {
      AND: [
        { size: parsedTroquelCode.size },
        { code: buildInsensitiveContains(parsedTroquelCode.code) },
      ],
    };
  }

  // 3) Número puro o número+sufijo: "9" (LIKE %9%), "93A".
  const { number, suffix } = splitCodeAndSuffix(search);
  if (/^\d+$/.test(number)) {
    const codeAnd = [{ code: buildInsensitiveContains(number) }];
    if (suffix) codeAnd.push({ suffix });
    const or = [codeAnd.length > 1 ? { AND: codeAnd } : codeAnd[0]];
    // El id solo se busca cuando el término es puramente numérico (sin sufijo).
    if (!suffix && !Number.isNaN(numericSearch)) {
      or.push({ id: numericSearch });
    }
    return { OR: or };
  }

  // 4) Texto libre: código que contenga, id si aplica, y tamaños que coincidan.
  const or = [{ code: buildInsensitiveContains(search) }];
  if (!Number.isNaN(numericSearch)) {
    or.push({ id: numericSearch });
  }
  if (matchedSizes.length > 0) {
    or.push({ size: { in: matchedSizes } });
  }

  return { OR: or };
};

const troquelSortMap = {
  id: (direction) => [{ id: direction }],
  code: (direction) => [{ code: direction }],
  description: (direction) => [{ description: direction }, { id: "asc" }],
  size: (direction) => [{ size: direction }],
  elaboration_date: (direction) => [{ elaboration_date: direction }],
  is_active: (direction) => [{ is_active: direction }, { id: "asc" }],
  // Ordenar por cantidad de productos asociados (Prisma ordena por el _count de
  // la relación). Barato para este volumen; lo paga el motor en el servidor.
  total_products: (direction) => [{ products: { _count: direction } }, { id: "asc" }],
};

const troquelListSelect = {
  id: true,
  elaboration_date: true,
  code: true,
  suffix: true,
  description: true,
  size: true,
  service_line_id: true,
  service_line: { select: { id: true, name: true } },
  createdAt: true,
  updatedAt: true,
  is_active: true,
  _count: {
    select: {
      images: { where: { is_active: true } },
      // Cuenta TODOS los productos asociados (activos e inactivos): basta saber
      // que el troquel está ligado a algún producto.
      products: true,
    },
  },
};

// ───────────── CREAR TROQUEL ─────────────
const createTroqueles = async (req, res) => {
  try {
    const { code, suffix, description, elaboration_date, size, is_active } =
      req.body;
    const normalizedCode = code?.trim();
    const codeError = validateTroquelCode(normalizedCode);

    if (codeError) {
      return res.status(400).json({
        status: "error",
        message: codeError,
      });
    }

    const { value: normalizedSuffix, error: suffixError } =
      normalizeSuffix(suffix);
    if (suffixError) {
      return res.status(400).json({ status: "error", message: suffixError });
    }

    if (!size || !knownSizes.includes(size)) {
      return res.status(400).json({
        status: "error",
        message: "El tamaño del troquel es obligatorio",
      });
    }

    const serviceLineId = parseServiceLineId(req.body.service_line_id);
    if (!serviceLineId) {
      return res.status(400).json({
        status: "error",
        message: "La línea de servicio del troquel es obligatoria",
      });
    }
    if (!(await serviceLineExists(serviceLineId))) {
      return res.status(400).json({
        status: "error",
        message: "La línea de servicio seleccionada no existe",
      });
    }

    const duplicateTroquel = await findTroquelBySizeAndCode({
      code: normalizedCode,
      size,
      suffix: normalizedSuffix,
    });

    if (duplicateTroquel) {
      return res.status(409).json({
        status: "warning",
        message: duplicateCodeMessage,
      });
    }

    const troquel = await prisma.troqueles.create({
      data: {
        code: normalizedCode,
        suffix: normalizedSuffix,
        description: description?.trim() || null,
        elaboration_date: elaboration_date
          ? new Date(elaboration_date)
          : new Date(),
        size,
        service_line_id: serviceLineId,
        is_active: normalizeIsActive(is_active, true),
      },
    });

    res.status(201).json({
      status: "success",
      message: "Troquel creado exitosamente",
      data: troquel,
    });
  } catch (error) {
    console.error(error);

    if (error?.code === "P2002") {
      return res.status(409).json({
        status: "warning",
        message: duplicateCodeMessage,
      });
    }

    res.status(500).json({
      status: "error",
      message: "Error al crear troquel",
    });
  }
};

// ───────────── OBTENER TODOS LOS TROQUELES ─────────────
const getTroqueles = async (req, res) => {
  try {
    const { page: requestedPage, pageSize } = parsePagination(req.query, {
      maxPageSize: 1000,
    });
    const { sortBy, sortDirection } = parseSort(req.query, {
      allowedSortBy: Object.keys(troquelSortMap),
      fallbackSortBy: "elaboration_date",
      fallbackSortDirection: "desc",
    });
    const sizeFilter = knownSizes.includes(req.query?.size)
      ? req.query.size
      : null;
    const serviceLineFilter = parseServiceLineId(req.query?.service_line_id);
    const where = {
      ...buildActiveWhere(req.query, buildTroquelSearchWhere(req.query?.search)),
      deleted_at: null, // los borrados (soft delete) no aparecen en la lista
      ...(sizeFilter ? { size: sizeFilter } : {}),
      ...(serviceLineFilter ? { service_line_id: serviceLineFilter } : {}),
    };
    const total = await prisma.troqueles.count({ where });
    const meta = buildPaginationMeta(requestedPage, pageSize, total);

    const troqueles = await prisma.troqueles.findMany({
      where,
      select: troquelListSelect,
      orderBy: troquelSortMap[sortBy](sortDirection),
      skip: (meta.page - 1) * meta.pageSize,
      take: meta.pageSize,
    });

    // Expone total_images (imágenes activas) y total_products (productos
    // asociados, activos e inactivos) y oculta el _count crudo.
    const data = troqueles.map(({ _count, ...troquel }) => ({
      ...troquel,
      total_images: _count?.images ?? 0,
      total_products: _count?.products ?? 0,
    }));

    res.status(200).json({
      status: "success",
      message: "Troqueles obtenidos exitosamente",
      data,
      meta,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      status: "error",
      message: "Error al obtener troqueles",
    });
  }
};

// ───────────── OBTENER TROQUEL POR ID ─────────────
const getTroquelesById = async (req, res) => {
  try {
    const troquelId = parseTroquelId(req.params.id);

    if (Number.isNaN(troquelId)) {
      return res.status(400).json({
        status: "error",
        message: "El id del troquel no es valido",
      });
    }

    const troquel = await prisma.troqueles.findUnique({
      where: { id: troquelId },
    });

    if (!troquel) {
      return res.status(404).json({
        status: "error",
        message: "Troquel no encontrado",
      });
    }

    res.status(200).json({
      status: "success",
      message: "Troquel obtenido exitosamente",
      data: troquel,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      status: "error",
      message: "Error al obtener troquel",
    });
  }
};

// ───────────── ACTUALIZAR TROQUEL ─────────────
const updateTroqueles = async (req, res) => {
  try {
    const troquelId = parseTroquelId(req.params.id);
    const { code, suffix, description, elaboration_date, size, is_active } =
      req.body;
    const normalizedCode = code?.trim();
    const codeError = validateTroquelCode(normalizedCode);

    if (Number.isNaN(troquelId)) {
      return res.status(400).json({
        status: "error",
        message: "El id del troquel no es valido",
      });
    }

    const troquelExists = await prisma.troqueles.findUnique({
      where: { id: troquelId },
    });

    if (!troquelExists) {
      return res.status(404).json({
        status: "error",
        message: "Troquel no encontrado",
      });
    }

    if (codeError) {
      return res.status(400).json({
        status: "error",
        message: codeError,
      });
    }

    const normalizedSize = size || troquelExists.size;

    if (!normalizedSize || !knownSizes.includes(normalizedSize)) {
      return res.status(400).json({
        status: "error",
        message: "El tamaño del troquel es obligatorio",
      });
    }

    // Línea de servicio: si no viene en el body, se conserva la actual.
    let normalizedServiceLineId = troquelExists.service_line_id;
    if (req.body.service_line_id != null && req.body.service_line_id !== "") {
      normalizedServiceLineId = parseServiceLineId(req.body.service_line_id);
      if (!normalizedServiceLineId) {
        return res.status(400).json({
          status: "error",
          message: "La línea de servicio del troquel no es válida",
        });
      }
      if (!(await serviceLineExists(normalizedServiceLineId))) {
        return res.status(400).json({
          status: "error",
          message: "La línea de servicio seleccionada no existe",
        });
      }
    }

    // Sufijo: si no viene en el body, se conserva el actual.
    let normalizedSuffix = troquelExists.suffix;
    if (suffix !== undefined) {
      const parsed = normalizeSuffix(suffix);
      if (parsed.error) {
        return res.status(400).json({ status: "error", message: parsed.error });
      }
      normalizedSuffix = parsed.value;
    }

    const duplicateTroquel = await findTroquelBySizeAndCode({
      code: normalizedCode,
      size: normalizedSize,
      suffix: normalizedSuffix,
      excludeId: troquelId,
    });

    if (duplicateTroquel) {
      return res.status(409).json({
        status: "warning",
        message: duplicateCodeMessage,
      });
    }

    const dataToUpdate = {
      code: normalizedCode,
      suffix: normalizedSuffix,
      description: description?.trim() || null,
      elaboration_date: elaboration_date
        ? new Date(elaboration_date)
        : troquelExists.elaboration_date,
      size: normalizedSize,
      service_line_id: normalizedServiceLineId,
      is_active: normalizeIsActive(is_active, troquelExists.is_active),
    };

    const troquel = await prisma.troqueles.update({
      where: { id: troquelId },
      data: dataToUpdate,
    });

    res.status(200).json({
      status: "success",
      message: "Troquel actualizado exitosamente",
      data: troquel,
    });
  } catch (error) {
    console.error(error);

    if (error?.code === "P2002") {
      return res.status(409).json({
        status: "warning",
        message: duplicateCodeMessage,
      });
    }

    res.status(500).json({
      status: "error",
      message: "Error al actualizar troquel",
    });
  }
};

// ───────────── ELIMINAR TROQUEL ─────────────
const deleteTroqueles = async (req, res) => {
  try {
    const troquelId = parseTroquelId(req.params.id);

    if (Number.isNaN(troquelId)) {
      return res.status(400).json({
        status: "error",
        message: "El id del troquel no es valido",
      });
    }

    const troquelExists = await prisma.troqueles.findUnique({
      where: { id: troquelId },
    });

    if (!troquelExists) {
      return res.status(404).json({
        status: "error",
        message: "Troquel no encontrado",
      });
    }

    // ¿Tiene productos asociados? (cualquiera, activo o inactivo)
    const productsCount = await prisma.product.count({
      where: { troquel_id: troquelId },
    });

    if (productsCount > 0) {
      // SOFT DELETE: se conserva el registro (histórico de órdenes/productos).
      // El índice único parcial libera el código para reutilizarlo.
      const troquel = await prisma.troqueles.update({
        where: { id: troquelId },
        data: { deleted_at: new Date(), is_active: false },
      });
      return res.status(200).json({
        status: "success",
        message: "Troquel eliminado (se conserva por tener productos asociados)",
        data: troquel,
      });
    }

    // Sin productos: chequeo defensivo de órdenes que lo referencien directo
    // (no debería ocurrir, pero evita romper la FK con un borrado físico).
    const ordersCount = await prisma.header_Production_Order.count({
      where: { troquel_id: troquelId },
    });

    if (ordersCount > 0) {
      const troquel = await prisma.troqueles.update({
        where: { id: troquelId },
        data: { deleted_at: new Date(), is_active: false },
      });
      return res.status(200).json({
        status: "success",
        message: "Troquel eliminado (se conserva por tener órdenes asociadas)",
        data: troquel,
      });
    }

    // HARD DELETE: sin productos ni órdenes. Se borran primero las imágenes
    // (objetos en R2 + filas) porque su FK es RESTRICT, y luego el troquel.
    const images = await prisma.troquel_Image.findMany({
      where: { troquel_id: troquelId },
      select: { storage_key: true },
    });
    await Promise.allSettled(images.map((img) => deleteObject(img.storage_key)));
    await prisma.troquel_Image.deleteMany({ where: { troquel_id: troquelId } });
    await prisma.troqueles.delete({ where: { id: troquelId } });

    res.status(200).json({
      status: "success",
      message: "Troquel eliminado permanentemente",
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      status: "error",
      message: "Error al eliminar troquel",
    });
  }
};

// ───────────── IMÁGENES DE TROQUEL (R2) ─────────────
const handleTroquelServiceError = (res, error, fallbackMessage) => {
  if (error instanceof HttpError) {
    return res
      .status(error.status)
      .json({ status: "error", message: error.message });
  }
  console.error(error);
  return res.status(500).json({ status: "error", message: fallbackMessage });
};

const getTroquelImages = async (req, res) => {
  try {
    const troquelId = parseTroquelId(req.params.id);

    if (Number.isNaN(troquelId)) {
      return res
        .status(400)
        .json({ status: "error", message: "El id del troquel no es valido" });
    }

    const images = await listTroquelImages(troquelId);

    res.status(200).json({
      status: "success",
      message: "Imágenes obtenidas exitosamente",
      data: images,
    });
  } catch (error) {
    handleTroquelServiceError(res, error, "Error al obtener las imágenes");
  }
};

const uploadTroquelImagesController = async (req, res) => {
  try {
    const troquelId = parseTroquelId(req.params.id);

    if (Number.isNaN(troquelId)) {
      return res
        .status(400)
        .json({ status: "error", message: "El id del troquel no es valido" });
    }

    const images = await attachTroquelImages(troquelId, req.files);

    res.status(201).json({
      status: "success",
      message: "Imágenes guardadas exitosamente",
      data: images,
    });
  } catch (error) {
    handleTroquelServiceError(res, error, "Error al guardar las imágenes");
  }
};

const deleteTroquelImage = async (req, res) => {
  try {
    const troquelId = parseTroquelId(req.params.id);
    const imageId = parseTroquelId(req.params.imageId);

    if (Number.isNaN(troquelId) || Number.isNaN(imageId)) {
      return res
        .status(400)
        .json({ status: "error", message: "El id no es valido" });
    }

    await removeTroquelImage(troquelId, imageId);

    res.status(200).json({
      status: "success",
      message: "Imagen eliminada exitosamente",
    });
  } catch (error) {
    handleTroquelServiceError(res, error, "Error al eliminar la imagen");
  }
};

// Productos asociados a un troquel (informativo; se consulta al abrir el modal).
// Incluye activos e inactivos: basta saber que está ligado a algún producto.
const getTroquelProducts = async (req, res) => {
  try {
    const troquelId = parseTroquelId(req.params.id);

    if (Number.isNaN(troquelId)) {
      return res
        .status(400)
        .json({ status: "error", message: "El id del troquel no es valido" });
    }

    const products = await prisma.product.findMany({
      where: { troquel_id: troquelId },
      select: {
        id: true,
        code: true,
        name: true,
        is_active: true,
        third: { select: { id: true, name: true, company_name: true } },
      },
      orderBy: [{ is_active: "desc" }, { code: "asc" }, { id: "asc" }],
    });

    res.status(200).json({
      status: "success",
      message: "Productos asociados obtenidos exitosamente",
      data: products,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      status: "error",
      message: "Error al obtener los productos asociados",
    });
  }
};

export {
  createTroqueles,
  getTroqueles,
  getTroquelesById,
  updateTroqueles,
  deleteTroqueles,
  getTroquelImages,
  getTroquelProducts,
  uploadTroquelImagesController,
  deleteTroquelImage,
};
