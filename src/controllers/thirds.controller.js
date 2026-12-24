import { prisma } from "../config/db.js";
import { buildActiveWhere, normalizeIsActive } from "../utils/active.js";
import {
  buildInsensitiveContains,
  buildPaginationMeta,
  parsePagination,
  parseSort,
} from "../utils/pagination.js";
import {
  isValidDocumentType,
  isValidPersonType,
  isValidThirdType,
} from "../constants/thirds.js";

const knownThirdTypes = ["CLIENTE", "PROVEEDOR", "OTROS"];
const knownPersonTypes = ["NATURAL", "JURIDICA"];
const knownDocumentTypes = ["NIT", "CC", "CE", "PASAPORTE"];

const serviceLinesSelect = {
  service_lines: {
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  },
};

const thirdDetailInclude = {
  ...serviceLinesSelect,
  products: {
    include: {
      troquel: {
        select: {
          id: true,
          code: true,
          size: true,
          elaboration_date: true,
          is_active: true,
        },
      },
      // Escalones de precio unitario por cantidad (menor a mayor).
      prices: {
        select: { id: true, quantity: true, unit_price: true },
        orderBy: { quantity: "asc" },
      },
    },
    orderBy: [{ is_active: "desc" }, { name: "asc" }, { id: "asc" }],
  },
};

// Líneas de servicio enviadas desde el formulario (array de ids, obligatorio).
const parseServiceLineIds = (body) => {
  const raw = body?.service_line_ids;
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];
};

// Valida que haya al menos una línea y que todas existan y estén activas.
const validateServiceLineIds = async (ids) => {
  if (!ids.length) {
    return "Debes seleccionar al menos una línea de servicio";
  }
  const found = await prisma.serviceLine.findMany({
    where: { id: { in: ids }, is_active: true },
    select: { id: true },
  });
  if (found.length !== ids.length) {
    return "Alguna línea de servicio no existe o está inactiva";
  }
  return null;
};

const buildThirdSearchWhere = (rawSearch) => {
  const search = rawSearch?.trim();

  if (!search) {
    return {};
  }

  const numericSearch = Number.parseInt(search, 10);
  const normalizedSearch = search.toLowerCase();
  const matchedThirdTypes = knownThirdTypes.filter((value) =>
    value.toLowerCase().includes(normalizedSearch),
  );
  const matchedPersonTypes = knownPersonTypes.filter((value) =>
    value.toLowerCase().includes(normalizedSearch),
  );
  const matchedDocumentTypes = knownDocumentTypes.filter((value) =>
    value.toLowerCase().includes(normalizedSearch),
  );

  const or = [
    { name: buildInsensitiveContains(search) },
    { email: buildInsensitiveContains(search) },
    { address: buildInsensitiveContains(search) },
    { company_name: buildInsensitiveContains(search) },
    { document_number: buildInsensitiveContains(search) },
  ];

  if (!Number.isNaN(numericSearch)) {
    or.push({ id: numericSearch });
  }

  if (matchedThirdTypes.length > 0) {
    or.push({ type_person: { in: matchedThirdTypes } });
  }

  if (matchedPersonTypes.length > 0) {
    or.push({ person_type: { in: matchedPersonTypes } });
  }

  if (matchedDocumentTypes.length > 0) {
    or.push({ document_type: { in: matchedDocumentTypes } });
  }

  return { OR: or };
};

const buildThirdTypeWhere = (rawTypePerson) => {
  const typePerson = rawTypePerson?.trim()?.toUpperCase();

  if (!typePerson || !knownThirdTypes.includes(typePerson)) {
    return {};
  }

  return { type_person: typePerson };
};

const thirdSortMap = {
  id: (direction) => [{ id: direction }],
  name: (direction) => [{ name: direction }],
  prefix: (direction) => [
    { prefix: { sort: direction, nulls: "last" } },
    { name: "asc" },
  ],
  email: (direction) => [{ email: direction }],
  type_person: (direction) => [{ type_person: direction }, { name: "asc" }],
  person_type: (direction) => [{ person_type: direction }, { name: "asc" }],
  company_name: (direction) => [{ company_name: direction }, { name: "asc" }],
  is_active: (direction) => [{ is_active: direction }, { name: "asc" }],
};

// Prefijo: mayúsculas, solo alfanumérico, máximo 4 caracteres.
const sanitizePrefix = (value) =>
  String(value ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 4);

const normalizeThirdPayload = (body, fallbackIsActive = true) => {
  const isCliente = body?.type_person === "CLIENTE";
  // El prefijo solo aplica a clientes; para otros tipos se limpia a null.
  const prefix = isCliente ? sanitizePrefix(body?.prefix) || null : null;

  return {
    name: body?.name?.trim(),
    email: body?.email?.trim() || null,
    address: body?.address?.trim(),
    type_person: body?.type_person,
    person_type: body?.person_type,
    document_type: body?.document_type,
    document_number: body?.document_number?.trim(),
    company_name: body?.company_name?.trim() || null,
    prefix,
    is_active: normalizeIsActive(body?.is_active, fallbackIsActive),
  };
};

const validateThirdPayload = async (payload, currentId = null) => {
  if (!payload.name) {
    return "El nombre es obligatorio";
  }

  if (!payload.email) {
    return "El email es obligatorio";
  }

  if (!/\S+@\S+\.\S+/.test(payload.email)) {
    return "El email no es válido";
  }

  if (!payload.address) {
    return "La dirección es obligatoria";
  }

  if (!payload.type_person || !isValidThirdType(payload.type_person)) {
    return "El tipo de tercero seleccionado no es válido";
  }

  if (!payload.person_type || !isValidPersonType(payload.person_type)) {
    return "El tipo de persona seleccionado no es válido";
  }

  if (!payload.document_type || !isValidDocumentType(payload.document_type)) {
    return "El tipo de documento seleccionado no es válido";
  }

  if (!payload.document_number) {
    return "El número de documento es obligatorio";
  }

  if (payload.type_person === "CLIENTE") {
    if (!payload.prefix) {
      return "El prefijo es obligatorio para clientes";
    }
    if (!/^[A-Z0-9]{1,4}$/.test(payload.prefix)) {
      return "El prefijo debe ser alfanumérico en mayúsculas de máximo 4 caracteres";
    }
    const duplicatePrefix = await prisma.thirds.findFirst({
      where: {
        prefix: payload.prefix,
        ...(currentId != null ? { id: { not: currentId } } : {}),
      },
      select: { id: true },
    });
    if (duplicatePrefix) {
      return "Ya existe un cliente con ese prefijo";
    }
  }

  const duplicateEmail = await prisma.thirds.findFirst({
    where: {
      email: {
        equals: payload.email,
        mode: "insensitive",
      },
      ...(currentId != null ? { id: { not: currentId } } : {}),
    },
    select: { id: true },
  });

  if (duplicateEmail) {
    return "Ya existe un tercero con ese email";
  }

  const duplicateDocument = await prisma.thirds.findFirst({
    where: {
      document_type: payload.document_type,
      document_number: payload.document_number,
      ...(currentId != null ? { id: { not: currentId } } : {}),
    },
    select: { id: true },
  });

  if (duplicateDocument) {
    return "Ya existe un tercero con ese tipo y número de documento";
  }

  return null;
};

const createThirds = async (req, res) => {
  try {
    const payload = normalizeThirdPayload(req.body, true);
    const serviceLineIds = parseServiceLineIds(req.body);
    const validationError =
      (await validateThirdPayload(payload)) ||
      (await validateServiceLineIds(serviceLineIds));

    if (validationError) {
      return res.status(400).json({
        status: "error",
        message: validationError,
      });
    }

    const third = await prisma.thirds.create({
      data: {
        ...payload,
        service_lines: { connect: serviceLineIds.map((id) => ({ id })) },
      },
      include: thirdDetailInclude,
    });
    res.status(201).json({
      status: "success",
      message: "Tercero creado exitosamente",
      data: { third },
    });
  } catch (error) {
    res
      .status(500)
      .json({ status: "error", message: "Error al crear tercero" });
  }
};
const getThirds = async (req, res) => {
  try {
    const { page: requestedPage, pageSize } = parsePagination(req.query, {
      maxPageSize: 1000,
    });
    const { sortBy, sortDirection } = parseSort(req.query, {
      allowedSortBy: Object.keys(thirdSortMap),
      fallbackSortBy: "name",
      fallbackSortDirection: "asc",
    });
    const filters = [
      buildThirdSearchWhere(req.query?.search),
      buildThirdTypeWhere(req.query?.typePerson),
    ].filter((filter) => Object.keys(filter).length > 0);
    const where = buildActiveWhere(
      req.query,
      filters.length > 0 ? { AND: filters } : {},
    );
    const total = await prisma.thirds.count({ where });
    const meta = buildPaginationMeta(requestedPage, pageSize, total);

    const thirds = await prisma.thirds.findMany({
      where,
      include: serviceLinesSelect,
      orderBy: thirdSortMap[sortBy](sortDirection),
      skip: (meta.page - 1) * meta.pageSize,
      take: meta.pageSize,
    });
    res.status(200).json({
      status: "success",
      message: "Terceros obtenidos exitosamente",
      data: { thirds },
      meta,
    });
  } catch (error) {
    res
      .status(500)
      .json({ status: "error", message: "Error al obtener terceros" });
  }
};
const getThirdsById = async (req, res) => {
  try {
    const { id } = req.params;
    const third = await prisma.thirds.findUnique({
      where: { id: parseInt(id) },
      include: thirdDetailInclude,
    });
    if (!third) {
      return res.status(404).json({
        status: "error",
        message: "Tercero no encontrado",
      });
    }
    res.status(200).json({
      status: "success",
      message: "Tercero obtenido exitosamente",
      data: { third },
    });
  } catch (error) {
    res
      .status(500)
      .json({ status: "error", message: "Error al obtener tercero" });
  }
};
const updateThirds = async (req, res) => {
  try {
    const { id } = req.params;
    const thirdId = parseInt(id);

    const thirdExists = await prisma.thirds.findUnique({
      where: { id: thirdId },
    });
    if (!thirdExists) {
      return res.status(404).json({
        status: "error",
        message: "Tercero no encontrado",
      });
    }

    const payload = normalizeThirdPayload(req.body, thirdExists.is_active);
    const serviceLineIds = parseServiceLineIds(req.body);
    const validationError =
      (await validateThirdPayload(payload, thirdId)) ||
      (await validateServiceLineIds(serviceLineIds));

    if (validationError) {
      return res.status(400).json({
        status: "error",
        message: validationError,
      });
    }

    const third = await prisma.thirds.update({
      where: { id: thirdId },
      data: {
        ...payload,
        service_lines: { set: serviceLineIds.map((id) => ({ id })) },
      },
      include: thirdDetailInclude,
    });
    res.status(200).json({
      status: "success",
      message: "Tercero actualizado exitosamente",
      data: { third },
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error al actualizar tercero",
    });
  }
};
const deleteThirds = async (req, res) => {
  try {
    const { id } = req.params;
    const thirdExists = await prisma.thirds.findUnique({
      where: { id: parseInt(id) },
    });
    if (!thirdExists) {
      return res.status(404).json({
        status: "error",
        message: "Tercero no encontrado",
      });
    }
    await prisma.thirds.update({
      where: { id: parseInt(id) },
      data: { is_active: false },
    });
    res.status(200).json({
      status: "success",
      message: "Tercero desactivado exitosamente",
    });
  } catch (error) {
    res
      .status(500)
      .json({ status: "error", message: "Error al desactivar tercero" });
  }
};

export { createThirds, getThirds, getThirdsById, updateThirds, deleteThirds };
