const TN_API = "https://api.tiendanube.com/v1";

// Avisos que necesita ShipFlow: pedido pagado (descuenta stock) y pedido
// cancelado / pago anulado (lo repone).
const EVENTOS = ["order/paid", "order/cancelled", "order/voided"];

// Registra (si no existen ya) las suscripciones a esos webhooks para que
// Tienda Nube avise apenas cambia una venta.
export async function registerTnWebhook(storeId: number, accessToken: string): Promise<void> {
  const webhookUrl = process.env.TN_REDIRECT_URI
    ? new URL("/api/webhooks/tiendanube", new URL(process.env.TN_REDIRECT_URI).origin).toString()
    : null;
  if (!webhookUrl) {
    console.warn("[tnWebhooks] TN_REDIRECT_URI no configurado, no se puede registrar el webhook");
    return;
  }

  const headers = {
    "Authentication": `bearer ${accessToken}`,
    "User-Agent": "ShipFlow/1.0",
    "Content-Type": "application/json",
  };

  let existentes: { event: string; url: string }[] = [];
  const listRes = await fetch(`${TN_API}/${storeId}/webhooks`, { headers });
  if (listRes.ok) existentes = await listRes.json() as { event: string; url: string }[];

  for (const event of EVENTOS) {
    if (existentes.some((w) => w.event === event && w.url === webhookUrl)) continue;
    const createRes = await fetch(`${TN_API}/${storeId}/webhooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ event, url: webhookUrl }),
    });
    if (!createRes.ok) {
      console.error(`[tnWebhooks] error registrando webhook ${event}:`, await createRes.text());
    }
  }
}
