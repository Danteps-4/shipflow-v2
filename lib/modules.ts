export const MODULE_KEYS = [
  "pedidos",
  "mercadolibre",
  "atencion",
  "stock",
  "finanzas",
  "creativo",
  "tickets",
  "retiros",
  "deposito",
  "despacho",
  "importaciones",
  "abastecimiento",
  "publicidad",
  "redes",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

export const ALL_MODULES: ModuleKey[] = [...MODULE_KEYS];

export const MODULE_LABELS: Record<ModuleKey, string> = {
  pedidos: "Pedidos",
  mercadolibre: "Mercado Libre",
  atencion: "Atención al Cliente",
  stock: "Stock",
  finanzas: "Finanzas",
  creativo: "Creativo",
  tickets: "Tickets de Soporte",
  retiros: "Retiros Presenciales",
  deposito: "Depósito",
  despacho: "Despacho",
  importaciones: "Importaciones",
  abastecimiento: "Abastecimiento",
  publicidad: "Publicidad",
  redes: "Redes Sociales",
};

export function isModuleKey(value: string): value is ModuleKey {
  return (MODULE_KEYS as readonly string[]).includes(value);
}
