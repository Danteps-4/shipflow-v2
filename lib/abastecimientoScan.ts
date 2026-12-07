// Búsqueda de un envío a partir de un código escaneado. Es una función pura (sin base de datos)
// para poder usarla tanto en el navegador como en los tests.

const normalizarCodigo = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

// El código de la etiqueta puede traer prefijos o sufijos además del tracking, así que se acepta que uno
// contenga al otro (si tienen al menos 8 caracteres). Los envíos abiertos van primero: lo normal es recibir
// algo que todavía está en camino.
export function encontrarEnvios<T extends { tracking: string | null; estado: string }>(envios: T[], codigo: string): T[] {
  const c = normalizarCodigo(codigo);
  if (!c) return [];
  const exactos = envios.filter(e => normalizarCodigo(e.tracking ?? "") === c);
  const lista = exactos.length ? exactos : envios.filter(e => {
    const t = normalizarCodigo(e.tracking ?? "");
    return !!t && Math.min(t.length, c.length) >= 8 && (c.includes(t) || t.includes(c));
  });
  return [...lista].sort((a, b) => Number(a.estado === "recibido") - Number(b.estado === "recibido"));
}
