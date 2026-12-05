// Edge Function: вебхук ЮKassa.
// Входящему JSON не доверяем: каждый объект перепроверяем запросом к API ЮKassa.
// Поддерживаются успешная оплата, отмена платежа и полный успешный возврат.
// Деплой с verify_jwt=false: ЮKassa не передаёт JWT Supabase.

import { createClient } from "npm:@supabase/supabase-js@2";

const SHOP_ID = Deno.env.get("YOOKASSA_SHOP_ID") ?? "";
const SECRET_KEY = Deno.env.get("YOOKASSA_SECRET_KEY") ?? "";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

type Money = { value?: string | number; currency?: string };

function toKopecks(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return Math.round((amount + Number.EPSILON) * 100);
}

async function getYooKassaObject(
  resource: "payments" | "refunds",
  id: string,
): Promise<Record<string, any> | null> {
  let response: Response;
  try {
    response = await fetch(
      `https://api.yookassa.ru/v3/${resource}/${encodeURIComponent(id)}`,
      {
        headers: {
          Authorization: "Basic " + btoa(`${SHOP_ID}:${SECRET_KEY}`),
        },
      },
    );
  } catch (error) {
    throw new Error(`не удалось связаться с API ЮKassa: ${error}`);
  }

  // Объект не существует — повторная доставка уведомления ничего не исправит.
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`API ЮKassa (${resource}) ответило HTTP ${response.status}`);
  }

  return await response.json();
}

function retryResponse(reason: string): Response {
  console.error("Вебхук не обработан, ЮKassa должна повторить доставку:", reason);
  // ЮKassa повторяет доставку, если endpoint возвращает не-2xx.
  return new Response("temporary processing error", { status: 500 });
}

Deno.serve(async (req: Request) => {
  const ok = () => new Response("ok", { status: 200 });

  if (req.method !== "POST") return ok();
  if (!SHOP_ID || !SECRET_KEY) {
    return retryResponse("не заданы YOOKASSA_SHOP_ID / YOOKASSA_SECRET_KEY");
  }

  let notification: Record<string, any>;
  try {
    notification = await req.json();
  } catch {
    console.error("Получено некорректное JSON-уведомление");
    return ok();
  }

  const eventName = notification?.event;
  const objectId = notification?.object?.id;
  if (typeof objectId !== "string" || !objectId) return ok();

  try {
    // --- Возврат ------------------------------------------------------------
    if (eventName === "refund.succeeded") {
      const refund = await getYooKassaObject("refunds", objectId);
      if (!refund) {
        console.warn("ЮKassa прислала refund.succeeded для неизвестного возврата");
        return ok();
      }
      if (refund.id !== objectId || refund.status !== "succeeded") {
        // Состояние из API — источник истины, не тело уведомления.
        console.warn("Возврат ещё не подтверждён API ЮKassa:", objectId);
        return retryResponse("статус возврата в API ЮKassa пока не succeeded");
      }

      const paymentId = refund.payment_id;
      if (typeof paymentId !== "string" || !paymentId) {
        return retryResponse("в объекте возврата отсутствует payment_id");
      }

      // Проверяем и сам платёж, связанный с возвратом.
      const payment = await getYooKassaObject("payments", paymentId);
      if (!payment || payment.id !== paymentId) {
        return retryResponse("не удалось получить исходный платёж возврата");
      }
      if (payment.status !== "succeeded") {
        return retryResponse("исходный платёж ещё не имеет статуса succeeded");
      }

      const { data: order, error: readError } = await supabase
        .from("orders")
        .select("id, amount, provider, provider_payment_id, status")
        .eq("provider", "yookassa")
        .eq("provider_payment_id", paymentId)
        .maybeSingle();

      if (readError) return retryResponse(`не удалось найти заказ: ${readError.message}`);
      if (!order) {
        console.warn("Возврат относится не к заказу этого сервиса:", paymentId);
        return ok();
      }

      // Дополнительная связь: orderId в платеже должен совпадать с найденным заказом.
      if (String(payment.metadata?.orderId ?? "") !== String(order.id)) {
        console.error("Не совпадает metadata.orderId у платежа:", paymentId);
        return ok();
      }

      const paymentAmount = toKopecks(payment.amount?.value);
      const orderAmount = toKopecks(order.amount);
      const refundAmount = toKopecks(refund.amount?.value);
      if (
        payment.amount?.currency !== "RUB" ||
        refund.amount?.currency !== "RUB" ||
        paymentAmount === null ||
        orderAmount === null ||
        refundAmount === null ||
        paymentAmount !== orderAmount
      ) {
        console.error("Сумма или валюта возврата не совпадает с заказом:", {
          orderId: order.id,
          paymentId,
          refundId: objectId,
        });
        return ok();
      }

      // Эта версия отмечает заказ refunded только при полном возврате.
      // Частичный возврат не должен ошибочно закрывать заказ как полностью
      // возвращённый; отдельный учёт частичных возвратов потребует таблицы
      // возвратов и в этой версии намеренно не выполняется.
      if (refundAmount !== paymentAmount) {
        console.info("Получен частичный возврат; статус заказа оставлен без изменения:", {
          orderId: order.id,
          refundId: objectId,
          refundAmount,
          paymentAmount,
        });
        return ok();
      }

      if (order.status === "refunded") return ok();

      const { error: updateError } = await supabase
        .from("orders")
        .update({ status: "refunded" })
        .eq("id", order.id)
        .eq("provider", "yookassa")
        .neq("status", "refunded");

      if (updateError) {
        return retryResponse(`не удалось отметить полный возврат: ${updateError.message}`);
      }

      console.info("Заказ отмечен как полностью возвращённый:", {
        orderId: order.id,
        refundId: objectId,
      });
      return ok();
    }

    // --- Платёж: успешная оплата / отмена ----------------------------------
    if (eventName !== "payment.succeeded" && eventName !== "payment.canceled") {
      return ok(); // прочие события этой интеграции не обрабатывает
    }

    const payment = await getYooKassaObject("payments", objectId);
    if (!payment) return ok();
    if (payment.id !== objectId) return ok();

    const orderId = payment.metadata?.orderId;
    if (!orderId) return ok();

    const { data: order, error: readError } = await supabase
      .from("orders")
      .select("id, amount, provider, provider_payment_id, status")
      .eq("id", orderId)
      .maybeSingle();

    if (readError) return retryResponse(`не удалось прочитать заказ: ${readError.message}`);
    if (!order || order.provider !== "yookassa") return ok();

    // create-payment записывает provider_payment_id после создания платежа
    // в ЮKassa. Если webhook приходит раньше, просим повторную доставку.
    if (!order.provider_payment_id) {
      return retryResponse("provider_payment_id ещё не записан в заказ");
    }
    if (order.provider_payment_id !== objectId) return ok();

    if (payment.status === "succeeded") {
      const paidAmount = toKopecks(payment.amount?.value);
      const expectedAmount = toKopecks(order.amount);
      if (
        payment.amount?.currency !== "RUB" ||
        paidAmount === null ||
        expectedAmount === null ||
        paidAmount !== expectedAmount
      ) {
        console.error("Сумма или валюта платежа не совпадает с заказом:", order.id);
        return ok();
      }

      // Повторный payment.succeeded не должен отменять уже обработанный возврат.
      const { error: updateError } = await supabase
        .from("orders")
        .update({ status: "paid", paid_at: new Date().toISOString() })
        .eq("id", orderId)
        .neq("status", "refunded");

      if (updateError) return retryResponse(`не удалось записать оплату: ${updateError.message}`);
    } else if (payment.status === "canceled") {
      // Позднее уведомление об отмене не должно затереть оплату или возврат.
      const { error: updateError } = await supabase
        .from("orders")
        .update({ status: "canceled" })
        .eq("id", orderId)
        .neq("status", "paid")
        .neq("status", "refunded");

      if (updateError) return retryResponse(`не удалось записать отмену: ${updateError.message}`);
    }

    return ok();
  } catch (error) {
    return retryResponse(String(error));
  }
});
