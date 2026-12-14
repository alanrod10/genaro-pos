/**
 * Fecha de hoy (YYYY-MM-DD) fija en America/Argentina/Jujuy (UTC-3),
 * independiente de UTC o de la zona horaria configurada en el navegador.
 */
export function fechaHoyJujuy(ahora: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Jujuy",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ahora);
}
