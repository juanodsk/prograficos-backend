import { prisma } from "../config/db.js";
import { buildActiveWhere, normalizeIsActive } from "../utils/active.js";
import {
  buildInsensitiveContains,
  buildPaginationMeta,
  parsePagination,
  parseSort,
} from "../utils/pagination.js";
import { parseTroquelSearchTerm } from "../utils/troquel.js";

const productInclude = {
  service_line: { select: { id: true, name: true } },
  troquel: {
    select: {
      id: true,
      code: true,
      size: true,
      elaboration_date: true,
    },
  },
  third: {
    select: {
      id: true,
      name: true,
      company_name: true,
      type_person: true,
      document_number: true,
      email: true,
      prefix: true,
    },
  },
  // Escalones de precio unitario por cantidad, de menor a mayor cantidad.
  prices: {
    select: { id: true, quantity: true, unit_price: true },
    orderBy: { quantity: "asc" },
  },
};

const buildProductSearchWhere = (rawSearch) => {
  const search = rawSearch?.trim();

  if (!search) {
    return {};
  }

  const numericSearch = Number.parseInt(search, 10);
  const normalizedSearch = search.toLowerCase();
  const parsedTroquelSearch = parseTroquelSearchTerm(search);
  const or = [
    { name: buildInsensitiveContains(search) },
    {
      third: {
        is: {
          name: buildInsensitiveContains(search),
        },
      },
    },
    {
      third: {
        is: {
          company_name: buildInsensitiveContains(search),
        },
      },
    },
    {
      troquel: {
        is: {
          code: buildInsensitiveContains(search),
        },
      },
    },
  ];

  if (parsedTroquelSearch?.size && parsedTroquelSearch.code) {
    or.push({
      troquel: {
        is: {
          size: parsedTroquelSearch.size,
          code: buildInsensitiveContains(parsedTroquelSearch.code),
        },
      },
    });
  }

  if (!Number.isNaN(numericSearch)) {
    or.push({ id: numericSearch });
    or.push({ troquel_id: numericSearch });
    or.push({ third_id: numericSearch });
  }

  if ("active".includes(normalizedSearch) || "activo".includes(normalizedSearch)) {
    or.push({ is_active: true });
  }

  if ("inactive".includes(normalizedSearch) || "inactivo".includes(normalizedSearch)) {
    or.push({ is_active: false });
  }

  return { OR: or };
};

const buildProductCustomerWhere = (rawCustomer) => {
  const customer = rawCustomer?.trim();

  if (!customer) {
    return {};
  }

  return {
    third: {
      is: {
        OR: [
          { name: buildInsensitiveContains(customer) },
          { company_name: buildInsensitiveContains(customer) },
        ],
      },
    },
  };
};

// Filtro exacto por cliente (para el dropdown del datatable).
const buildProductThirdWhere = (rawThirdId) => {
  const thirdId = Number(rawThirdId);
  if (!Number.isInteger(thirdId) || thirdId <= 0) {
    return {};
  }
  return { third_id: thirdId };
};

const productSortMap = {
  id: (direction) => [{ id: direction }],
  name: (direction) => [{ name: direction }],
  service_line: (direction) => [
    { service_line: { name: direction } },
    { id: "asc" },
  ],
  third: (direction) => [{ third: { name: direction } }, { id: "asc" }],
  troquel: (direction) => [{ troquel: { code: direction } }, { id: "asc" }],
  is_active: (direction) => [{ is_active: direction }, { id: "asc" }],
};

// Un producto ACTIVO necesita al menos un precio por cantidad (las remisiones lo
// requieren). Un producto inactivo puede guardarse sin precios, para no obligar a
// inventar uno solo por desactivar un producto antiguo.
const PRICES_REQUIRED_MESSAGE =
  "Agrega al menos un precio por cantidad para un producto activo";

const MAX_PRICE_QUANTITY = 10_000_000;
const MAX_UNIT_PRICE = 9_999_999_999; // límite de Decimal(12,2)

// Escalones de precio: [{ quantity, unit_price }] = precio UNITARIO (COP) según la
// cantidad pedida. Devuelve { value, error }:
//   - value === undefined  -> el body no trae `prices` (en edición no se tocan).
//   - value === []         -> sin escalones (en edición borra los existentes).
// Ordena por cantidad ascendente y rechaza cantidades repetidas.
const parseProductPrices = (rawPrices) => {
  if (rawPrices === undefined) return { value: undefined };
  if (!Array.isArray(rawPrices)) {
    return { error: "Los precios por cantidad deben enviarse como una lista" };
  }

  const prices = [];
  const seen = new Set();

  for (const row of rawPrices) {
    const quantity = Number(row?.quantity);
    const unitPrice = Number(row?.unit_price);

    if (
      !Number.isInteger(quantity) ||
      quantity <= 0 ||
      quantity > MAX_PRICE_QUANTITY
    ) {
      return {
        error: `La cantidad de cada margen debe ser un entero entre 1 y ${MAX_PRICE_QUANTITY.toLocaleString("es-CO")}`,
      };
    }

    if (!Number.isFinite(unitPrice) || unitPrice <= 0 || unitPrice > MAX_UNIT_PRICE) {
      return {
        error: `El precio del margen de ${quantity.toLocaleString("es-CO")} unidades debe ser un número mayor a 0`,
      };
    }

    if (seen.has(quantity)) {
      return {
        error: `La cantidad ${quantity.toLocaleString("es-CO")} está repetida en los precios`,
      };
    }

    seen.add(quantity);
    prices.push({ quantity, unit_price: unitPrice });
  }

  prices.sort((a, b) => a.quantity - b.quantity);
  return { value: prices };
};

// Código = prefijo del cliente + número. Se normaliza a mayúsculas alfanuméricas.
const normalizeProductCode = (value) => {
  const normalized = String(value ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  return normalized || null;
};

const normalizeProductPayload = (body, currentIsActive = true) => ({
  name: body?.name?.trim() ? body.name.trim() : null,
  code: normalizeProductCode(body?.code),
  troquel_id: body?.troquel_id != null ? Number(body.troquel_id) : NaN,
  third_id: body?.third_id != null ? Number(body.third_id) : NaN,
  service_line_id:
    body?.service_line_id != null ? Number(body.service_line_id) : NaN,
  // sale_price está deprecado: no se lee ni se escribe (los precios viven en
  // product_prices). La columna queda intacta hasta su eliminación.
  is_active: normalizeIsActive(body?.is_active, currentIsActive),
});

const validateProductPayload = async (payload, currentProductId = null) => {
  if (!Number.isInteger(payload.service_line_id) || payload.service_line_id <= 0) {
    return "Debes seleccionar una línea de servicio";
  }

  if (Number.isNaN(payload.troquel_id)) {
    return "Debes seleccionar un troquel";
  }

  if (Number.isNaN(payload.third_id)) {
    return "Debes seleccionar un tercero";
  }

  const [serviceLine, troquel, third] = await Promise.all([
    prisma.serviceLine.findFirst({
      where: {
        id: payload.service_line_id,
        is_active: true,
      },
      select: { id: true },
    }),
    prisma.troqueles.findFirst({
      where: {
        id: payload.troquel_id,
        is_active: true,
      },
    }),
    prisma.thirds.findFirst({
      where: {
        id: payload.third_id,
        is_active: true,
      },
      include: { service_lines: { select: { id: true } } },
    }),
  ]);

  if (!serviceLine) {
    return "La línea de servicio seleccionada no existe o está inactiva";
  }

  if (!troquel) {
    return "El troquel seleccionado no existe o está inactivo";
  }

  if (!third) {
    return "El tercero seleccionado no existe o está inactivo";
  }

  const thirdBelongsToLine = third.service_lines?.some(
    (line) => line.id === payload.service_line_id,
  );
  if (!thirdBelongsToLine) {
    return "El tercero seleccionado no pertenece a la línea de servicio elegida";
  }

  // El código es opcional. Si viene, debe ser prefijo del cliente + número
  // entero positivo, y único por cliente.
  if (payload.code) {
    if (!third.prefix) {
      return "El cliente no tiene prefijo configurado para asignar un código";
    }
    if (payload.code.length > 7) {
      return "El código del producto supera la longitud permitida";
    }
    if (!payload.code.startsWith(third.prefix)) {
      return "El código debe iniciar con el prefijo del cliente";
    }
    const numberPart = payload.code.slice(third.prefix.length);
    if (!/^[1-9]\d*$/.test(numberPart)) {
      return "El código debe ser el prefijo seguido de un número entero positivo";
    }
    const duplicateCode = await prisma.product.findFirst({
      where: {
        third_id: payload.third_id,
        code: payload.code,
        ...(currentProductId != null ? { id: { not: currentProductId } } : {}),
      },
      select: { id: true },
    });
    if (duplicateCode) {
      return "El código del producto ya existe, debe ser único por cliente";
    }
  }

  return null;
};

const createProduct = async (req, res) => {
  try {
    const payload = normalizeProductPayload(req.body);
    const validationError = await validateProductPayload(payload);

    if (validationError) {
      return res.status(400).json({
        status: "error",
        message: validationError,
      });
    }

    const { value: prices, error: pricesError } = parseProductPrices(
      req.body?.prices,
    );

    if (pricesError) {
      return res.status(400).json({ status: "error", message: pricesError });
    }

    if (payload.is_active && !prices?.length) {
      return res
        .status(400)
        .json({ status: "error", message: PRICES_REQUIRED_MESSAGE });
    }

    // Producto y escalones se crean en una sola escritura (atómica).
    const product = await prisma.product.create({
      data: {
        ...payload,
        ...(prices?.length ? { prices: { create: prices } } : {}),
      },
      include: productInclude,
    });

    res.status(201).json({
      status: "success",
      message: "Producto creado exitosamente",
      data: { product },
    });
  } catch (error) {
    console.log(error);
    res.status(500).json({
      status: "error",
      message: "Error al crear el producto",
    });
  }
};

const getProduct = async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    const product = await prisma.product.findUnique({
      where: { id },
      include: productInclude,
    });

    if (!product) {
      return res.status(404).json({
        status: "error",
        message: "Producto no encontrado",
      });
    }

    res.status(200).json({
      status: "success",
      data: { product },
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error al obtener el producto",
    });
  }
};

const getProducts = async (req, res) => {
  try {
    const { page: requestedPage, pageSize } = parsePagination(req.query, {
      maxPageSize: 1000,
    });
    const { sortBy, sortDirection } = parseSort(req.query, {
      allowedSortBy: Object.keys(productSortMap),
      fallbackSortBy: "third",
      fallbackSortDirection: "asc",
    });
    const filters = [
      buildProductSearchWhere(req.query?.search),
      buildProductCustomerWhere(req.query?.customer),
      buildProductThirdWhere(req.query?.third_id),
    ].filter((filter) => Object.keys(filter).length > 0);
    const where = buildActiveWhere(
      req.query,
      filters.length > 0 ? { AND: filters } : {},
    );
    const total = await prisma.product.count({ where });
    const meta = buildPaginationMeta(requestedPage, pageSize, total);

    const products = await prisma.product.findMany({
      where,
      include: productInclude,
      orderBy: productSortMap[sortBy](sortDirection),
      skip: (meta.page - 1) * meta.pageSize,
      take: meta.pageSize,
    });

    res.status(200).json({
      status: "success",
      data: { products },
      meta,
    });
  } catch (error) {
    console.log(error);
    res.status(500).json({
      status: "error",
      message: "Error al obtener los productos",
    });
  }
};

const updateProduct = async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    const existingProduct = await prisma.product.findUnique({
      where: { id },
    });

    if (!existingProduct) {
      return res.status(404).json({
        status: "error",
        message: "Producto no encontrado",
      });
    }

    const payload = normalizeProductPayload(req.body, existingProduct.is_active);
    const validationError = await validateProductPayload(payload, id);

    if (validationError) {
      return res.status(400).json({
        status: "error",
        message: validationError,
      });
    }

    const { value: prices, error: pricesError } = parseProductPrices(
      req.body?.prices,
    );

    if (pricesError) {
      return res.status(400).json({ status: "error", message: pricesError });
    }

    // Cuántos escalones tendrá el producto tras guardar: los enviados, o los que
    // ya tiene si el body no trae `prices` (en ese caso no se tocan).
    const pricesAfterSave =
      prices !== undefined
        ? prices.length
        : await prisma.productPrice.count({ where: { product_id: id } });

    if (payload.is_active && pricesAfterSave === 0) {
      return res
        .status(400)
        .json({ status: "error", message: PRICES_REQUIRED_MESSAGE });
    }

    // Si el body trae `prices`, se reemplazan todos los escalones; si no viene,
    // se conservan. Todo en una transacción para no dejar el producto a medias.
    const product = await prisma.$transaction(async (tx) => {
      if (prices !== undefined) {
        await tx.productPrice.deleteMany({ where: { product_id: id } });

        if (prices.length > 0) {
          await tx.productPrice.createMany({
            data: prices.map((price) => ({ ...price, product_id: id })),
          });
        }
      }

      return tx.product.update({
        where: { id },
        data: payload,
        include: productInclude,
      });
    });

    res.status(200).json({
      status: "success",
      message: "Producto actualizado exitosamente",
      data: { product },
    });
  } catch (error) {
    console.log(error);
    res.status(500).json({
      status: "error",
      message: "Error al actualizar el producto",
    });
  }
};

// Eliminación DEFINITIVA (no lógica). Solo se bloquea si el producto está en
// alguna orden (dato histórico). Si no, se borra de la BD: al eliminar la fila
// la asociación con el troquel se rompe sola, y el troquel físico queda intacto
// y libre. La inactivación (is_active) es otra cosa y se maneja desde la edición.
const deleteProduct = async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    const existingProduct = await prisma.product.findUnique({
      where: { id },
    });

    if (!existingProduct) {
      return res.status(404).json({
        status: "error",
        message: "Producto no encontrado",
      });
    }

    // Único candado: ¿está asociado a alguna orden? No se puede borrar.
    const ordersCount = await prisma.header_Production_Order.count({
      where: { product_id: id },
    });

    if (ordersCount > 0) {
      return res.status(409).json({
        status: "error",
        message:
          "No se puede eliminar: el producto está asociado a una o más órdenes.",
      });
    }

    // Sin órdenes → borrado real. El troquel asociado no se toca (solo se libera
    // la relación al desaparecer el producto).
    await prisma.product.delete({ where: { id } });

    res.status(200).json({
      status: "success",
      message: "Producto eliminado definitivamente.",
    });
  } catch (error) {
    console.log(error);
    res.status(500).json({
      status: "error",
      message: "Error al eliminar el producto",
    });
  }
};

// Verifica si un código ya existe para un cliente (para validación en blur).
const checkProductCode = async (req, res) => {
  try {
    const thirdId = Number(req.query.third_id);
    const code = normalizeProductCode(req.query.code);
    const excludeId = req.query.excludeId ? Number(req.query.excludeId) : null;

    if (!Number.isInteger(thirdId) || thirdId <= 0 || !code) {
      return res.status(400).json({
        status: "error",
        message: "Parámetros inválidos para verificar el código",
      });
    }

    const existing = await prisma.product.findFirst({
      where: {
        third_id: thirdId,
        code,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });

    res.status(200).json({
      status: "success",
      data: { exists: Boolean(existing) },
    });
  } catch (error) {
    console.log(error);
    res.status(500).json({
      status: "error",
      message: "Error al verificar el código del producto",
    });
  }
};

// Clientes (terceros) activos que tienen al menos un producto. Fuente de verdad
// para el dropdown de filtro por cliente: distintos (una fila por tercero).
const getProductClients = async (_req, res) => {
  try {
    const clients = await prisma.thirds.findMany({
      where: { is_active: true, products: { some: {} } },
      select: { id: true, name: true, company_name: true },
      orderBy: [{ company_name: "asc" }, { name: "asc" }],
    });
    res.status(200).json({ status: "success", data: clients });
  } catch (error) {
    console.log(error);
    res.status(500).json({
      status: "error",
      message: "Error al obtener los clientes",
    });
  }
};

export {
  createProduct,
  getProduct,
  getProducts,
  getProductClients,
  checkProductCode,
  updateProduct,
  deleteProduct,
};
