// Шаг 7: оплата услуги. Документы откроются автоматически после оплаты —
// шаг опрашивает статус заказа в базе (без действий оператора).
//
// Оплата привязана к содержимому анкеты (draftHash): одна оплата — один
// комплект документов для одного состояния данных. Изменение года или
// любых полей после оплаты требует новой оплаты; возврат тех же данных
// снова открывает уже оплаченный комплект (purchases в черновике).
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useWizard } from "../WizardContext.jsx";
import { selfService } from "../../data/content.js";
import { getAccount } from "../../lib/account.js";
import { fmtRub } from "../../lib/format.js";
import { hasRefund } from "../../data/wizard.js";
import { refundDeadlineYear } from "../../lib/ndfl/refs.js";
import { computeDraftHash, draftSnapshot, findPurchase } from "../../lib/draftHash.js";
import {
  createOrder,
  createOperatorPaidOrder,
  payMockOrder,
  fetchOrderStatus,
  isTestPayment,
} from "../../lib/payments.js";
import { hasOperatorSession, clearOperatorSession } from "../../lib/supabase.js";
import { ymGoal, ymGoalOnce, ymPurchase } from "../../lib/metrika.js";
import { preloadDocAssets } from "../../lib/preloadDocs.js";

// Работает ли хранилище прямо сейчас. Приватный режим Safari и запрет
// «сайт не может хранить данные» ведут себя одинаково: setItem бросает.
function storageWorks() {
  try {
    const k = "ns.probe";
    localStorage.setItem(k, "1");
    localStorage.removeItem(k);
    return true;
  } catch {
    return false;
  }
}

export default function StepPayment({ onPaid, calc }) {
  const { draft, dispatch, flushDraft } = useWizard();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [hash, setHash] = useState(null); // null = ещё считается
  const order = draft.order;

  // Два случая, когда декларация на возврат денег не принесёт. Оба видны
  // ДО оплаты, и оба человек узнавал только после — уже заплатив.
  const wantsRefund = hasRefund(draft);
  const deadlinePassed =
    wantsRefund && new Date().getFullYear() > refundDeadlineYear(draft.year);
  const nothingToRefund = wantsRefund && !(calc?.refund > 0);
  // Третий случай: браузер запрещает хранение (приватный режим, запрет
  // сайту хранить данные). Переход на страницу ЮKassa тогда стирает анкету
  // вместе с номером заказа — деньги спишутся, а восстановить будет нечего.
  // Проверяем ДО оплаты: предупредить дешевле, чем возвращать платёж.
  const storageBlocked = !storageWorks();
  const zeroReason = !(calc?.totalWithheld > 0)
    ? "в доходах не указан удержанный налог"
    : !(calc?.totalDeduction > 0)
      ? "не заполнены суммы вычета"
      : "удержанный налог уже полностью зачтён";
  const canceled = order?.status === "canceled";

  // Хеш текущей анкеты (асинхронный — до готовности ничего не решаем).
  useEffect(() => {
    let alive = true;
    computeDraftHash(draft).then((h) => alive && setHash(h));
    return () => {
      alive = false;
    };
  }, [draft]);

  const purchase = findPurchase(draft, hash);
  const paidOrder = order?.status === "paid";

  // Цель Метрики: клиент дошёл до шага оплаты (низ воронки перед деньгами).
  // Один раз за визит: шаг монтируется заново на каждом «Назад → Далее»,
  // и обычная цель насчитывала вдвое больше дошедших, чем было людей.
  useEffect(() => {
    ymGoalOnce("wizard_payment_step");
  }, []);

  // Пока человек читает карточку оплаты (или ждёт вебхук после возврата с
  // ЮKassa) — догреваем бланк ФНС и шрифты под его год. Это второй этап
  // предзагрузки: код движка уже скачан на шаге «Проверка». Смысл один —
  // не заставлять ждать мегабайты того, кто уже заплатил.
  useEffect(() => {
    preloadDocAssets(Number(draft.year) || null);
  }, [draft.year]);

  // Заказ оплачен (поллинг или возврат с ЮKassa) → фиксируем покупку.
  // Хеш и снимок данных записаны в заказ при его создании — покупка всегда
  // соответствует данным, за которые клиент реально заплатил, даже если
  // анкету успели изменить, пока шла оплата.
  useEffect(() => {
    if (!paidOrder || hash === null) return;
    // Цель Метрики: оплата подтверждена — главная конверсия воронки
    // (+ покупка в e-commerce). Оператор — не конверсия, не считаем.
    // ADD_PURCHASE очищает order, поэтому цель не задублируется при ремаунте.
    if (order.provider !== "operator") {
      ymGoal("wizard_paid", { amount: order.amount });
      ymPurchase(order.id, order.amount);
    }
    dispatch({
      type: "ADD_PURCHASE",
      purchase: {
        id: order.id,
        provider: order.provider,
        // status нужен fetchOrderStatus для local-заказов (без базы);
        // для mock/yookassa статус всё равно перепроверяется в базе.
        status: "paid",
        amount: order.amount,
        paidAt: new Date().toISOString(),
        draftHash: order.draftHash || hash,
        snapshot: order.snapshot || draftSnapshot(draft),
      },
    });
  }, [paidOrder, hash]); // eslint-disable-line react-hooks/exhaustive-deps

  // Автопереход к документам.
  //
  // Человеку на этом экране написано: «подтверждение придёт в течение минуты,
  // и документы откроются автоматически». До 15.10.2026 это было неправдой:
  // поллинг видел оплату, обновлял состояние и останавливался, а onPaid
  // вызывался только по нажатию кнопки. Обещание в интерфейсе должно быть
  // правдой — либо делаем, либо не обещаем.
  //
  // Два условия, и оба обязательны:
  //
  //   sawPayment — оплату увидел поллинг в этом сеансе. Без этого условия
  //     экран уводил бы вперёд КАЖДЫЙ раз, когда он отрисован для уже
  //     оплаченной анкеты, и человек, нажавший «Назад» на «Документах», не
  //     смог бы уйти с шага оплаты: его бросало бы обратно по кругу.
  //
  //   purchase — покупка уже записана соседним эффектом (он объявлен выше,
  //     поэтому в том же коммите отрабатывает раньше). Уйти со страницы до
  //     него нельзя: StepPayment размонтируется, ADD_PURCHASE не выполнится,
  //     и оплата не будет зафиксирована ни в состоянии, ни в целях Метрики.
  //
  // Оба флага живут в refs и сбрасываются при размонтировании шага — именно
  // поэтому «Назад» с «Документов» не уводит человека вперёд по кругу.
  const sawPayment = useRef(false);
  const advanced = useRef(false);
  useEffect(() => {
    if (!sawPayment.current || advanced.current || !purchase) return;
    advanced.current = true;
    onPaid();
  }, [purchase]); // eslint-disable-line react-hooks/exhaustive-deps

  // Поллинг статуса: после редиректа с ЮKassa (или в соседней вкладке)
  // заказ становится paid — открываем документы автоматически.
  // paid и canceled — терминальные статусы, дальше не опрашиваем.
  const timer = useRef(0);
  useEffect(() => {
    if (!order || paidOrder || canceled || order.provider === "local") return undefined;
    let alive = true;
    const tick = async () => {
      try {
        const status = await fetchOrderStatus(order);
        if (!alive) return;
        if (status !== order.status) {
          if (status === "paid") sawPayment.current = true;
          dispatch({ type: "SET_ORDER", order: { ...order, status } });
        }
        if (status === "paid" || status === "canceled") return;
      } catch {
        /* сеть мигнула — попробуем в следующем тике */
      }
      if (alive) timer.current = setTimeout(tick, 3000);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.status]);

  // Режим оператора: сотрудник вошёл на /operator (токен Supabase Auth в
  // браузере) — документы формируются без оплаты. Заказ создаётся в базе
  // сразу оплаченным (RPC доступна только роли authenticated), поэтому
  // серверная проверка на шаге «Документы» проходит как обычно.
  // Признак держим в состоянии, а не читаем из localStorage на каждый рендер:
  // человеку нужна возможность выйти из этого режима прямо здесь (кнопка ниже).
  // Срок сессии проверяется внутри hasOperatorSession — истёкший токен больше
  // не считается оператором, иначе экран оплаты подменялся навсегда.
  const [operator, setOperator] = useState(() => hasOperatorSession());
  const [opExpired, setOpExpired] = useState(false);

  // Выход из режима оператора прямо с шага оплаты. Без него человек с чужой
  // (или своей давней) сессией оператора в этом браузере оказывался в тупике:
  // кнопки «Оплатить 199 ₽» на экране нет вовсе.
  const leaveOperator = () => {
    clearOperatorSession();
    setOpExpired(false);
    setOperator(false);
  };

  const startOperator = async () => {
    if (hash === null) return;
    setBusy(true);
    setError("");
    setOpExpired(false);
    try {
      const created = await createOperatorPaidOrder();
      // Кнопка обещает «сформировать документы» — значит после неё должны
      // открыться документы, а не ещё один экран с ещё одной кнопкой.
      // Оператор заполняет анкеты весь день, и этот лишний клик он делал
      // на каждой (см. sawPayment выше: ту же роль играет здесь).
      sawPayment.current = true;
      dispatch({
        type: "SET_ORDER",
        order: { ...created, draftHash: hash, snapshot: draftSnapshot(draft) },
      });
    } catch (e) {
      if (e.status === 401 || e.status === 403) setOpExpired(true);
      else
        setError(
          "Не получилось создать заказ оператора. Проверьте интернет и что миграция operator-orders применена в Supabase." +
            (import.meta.env.DEV ? ` (${e.message})` : "")
        );
    } finally {
      setBusy(false);
    }
  };

  // Переход по ссылке не мгновенный. Пока браузер загружает кассу,
  // не показываем повторную оплату и не принимаем второй клик.
  const [redirecting, setRedirecting] = useState(false);
  useEffect(() => {
    if (!redirecting) return;
    const reset = () => setRedirecting(false);
    const onShow = (event) => {
      if (event.persisted) reset(); // «Назад» из кассы через bfcache
    };
    window.addEventListener("pageshow", onShow);
    const fallback = window.setTimeout(reset, 15000);
    return () => {
      window.clearTimeout(fallback);
      window.removeEventListener("pageshow", onShow);
    };
  }, [redirecting]);

  const start = async () => {
    if (busy || redirecting) return;
    if (hash === null) return; // хеш ещё считается
    setBusy(true);
    setError("");
    try {
      let current = order;
      // Существующий заказ создан для других данных — он недействителен.
      if (current && current.draftHash && current.draftHash !== hash) {
        if (
          current.provider === "yookassa" &&
          current.status === "waiting" &&
          !window.confirm(
            "Данные анкеты изменились. Прежний неоплаченный счёт станет недействительным — не оплачивайте его. Создать новый счёт?"
          )
        ) {
          setBusy(false);
          return;
        }
        current = null;
      }
      // Для незавершённого платежа повторно используем его ссылку.
      if (!current || current.status === "canceled" || current.status === "paid") {
        const created = await createOrder(getAccount()?.id, {
          phone: draft.personal.phone,
          email: getAccount()?.email,
        });
        // Хеш и снимок анкеты фиксируются в заказе: оплата действует именно
        // для этих данных, что бы ни происходило с черновиком дальше.
        current = { ...created, draftHash: hash, snapshot: draftSnapshot(draft) };
        ymGoal("wizard_order", { provider: current.provider });
        dispatch({ type: "SET_ORDER", order: current });
      }
      if (current.provider === "yookassa") {
        if (!current.confirmationUrl)
          throw new Error("платёжная страница не получена");
        // Черновик с id заказа должен лечь в localStorage ДО ухода со
        // страницы — иначе возврат с оплаты не найдёт заказ. Передаём заказ
        // явно: диспатч мог ещё не отрендериться.
        flushDraft({ order: current });
        setRedirecting(true);
        window.location.assign(current.confirmationUrl);
        return;
      }
      // Тестовый режим: имитируем успешную оплату. Переход к документам тут
      // такой же автоматический, как после возврата с ЮKassa: оплату мы
      // увидели сами, в этом же сеансе (см. sawPayment выше).
      const paidMock = await payMockOrder(current);
      if (paidMock?.status === "paid") sawPayment.current = true;
      dispatch({ type: "SET_ORDER", order: paidMock });
    } catch (e) {
      setRedirecting(false);
      // Цель Метрики: платёж не создался. Без неё сбой ЮKassa или edge-функции
      // виден только пользователю — в отчётах он выглядит как «передумал».
      ymGoal("pay_error", { reason: String(e?.message || e).slice(0, 80) });
      setError(
        "Не получилось создать оплату. Проверьте интернет и попробуйте ещё раз." +
          (import.meta.env.DEV ? ` (${e.message})` : "")
      );
    } finally {
      setBusy(false);
    }
  };

  // Хеш ещё считается — нейтральное состояние, чтобы не мигать плашками.
  if (hash === null) {
    return <p className="wiz__note">Проверяем оплату…</p>;
  }

  // Текущее состояние анкеты уже оплачено (покупка найдена по хешу).
  if (purchase || (paidOrder && (order.draftHash || hash) === hash)) {
    return (
      <div>
        <div className="doc-note doc-note--ok">
          Оплата получена. Спасибо!
        </div>
        <button type="button" className="btn btn--primary btn--lg" onClick={onPaid}>
          Перейти к документам
        </button>
      </div>
    );
  }

  const waiting =
    order?.provider === "yookassa" &&
    order?.status === "waiting" &&
    order?.draftHash === hash;
  const changedAfterPayment = (draft.purchases || []).length > 0;

  // Оператор: вместо карточки оплаты — формирование без оплаты.
  if (operator) {
    return (
      <div>
        <div className="wiz__pay card">
          <h3 className="card__title">Режим оператора</h3>
          <p className="card__text">
            Вы вошли как оператор — оплата не требуется. Комплект документов
            будет сформирован по текущим данным анкеты; заказ останется в базе
            с пометкой «operator» (0 ₽).
          </p>
          <button
            type="button"
            className="btn btn--primary btn--lg btn--block"
            disabled={busy}
            onClick={startOperator}
          >
            {busy ? "Создаём заказ…" : "Сформировать документы без оплаты"}
          </button>
          {opExpired && (
            <div className="doc-note doc-note--err" style={{ marginTop: 12 }}>
              Сессия оператора истекла. Войдите заново в{" "}
              <Link to="/operator">кабинет оператора</Link> и вернитесь сюда —
              анкета сохранится.
            </div>
          )}
          {error && <div className="form__error">{error}</div>}
          <p className="card__text" style={{ marginTop: 12 }}>
            Вы не оператор и попали сюда случайно?{" "}
            <button type="button" className="link-btn" onClick={leaveOperator}>
              Выйти из режима оператора и оплатить как обычно
            </button>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div>
      {isTestPayment() && (
        <div className="doc-note doc-note--err">
          Тестовый режим: оплата имитируется, деньги не списываются. Перед запуском
          рекламы подключим ЮKassa — кнопка останется той же.
        </div>
      )}
      {changedAfterPayment && (
        <div className="doc-note doc-note--err">
          Анкета изменилась после оплаты. Каждая декларация — за один год и на
          одного человека — оплачивается отдельно. Прежние оплаченные документы
          останутся доступны, если вернуть прежние данные.
        </div>
      )}
      {canceled && (
        <div className="doc-note doc-note--err">
          Платёж был отменён. Нажмите «Оплатить» ещё раз — мы создадим новый.
        </div>
      )}

      <div className="wiz__pay card">
        <h3 className="card__title">{selfService.name}</h3>
        <p className="card__text">{selfService.description}</p>
        {/* Предупреждения ДО оплаты. Человек платит за декларацию, которая
            в этих двух случаях денег ему не вернёт — узнать об этом он должен
            здесь, а не после списания. Кнопку не блокируем: подать декларацию
            можно и с нулевым возвратом (например, чтобы отчитаться), но
            решение остаётся за человеком. */}
        {storageBlocked && (
          <div className="doc-note doc-note--err">
            Браузер не разрешает сайту сохранять данные — скорее всего, включён
            приватный режим. При переходе на страницу оплаты анкета и номер
            заказа пропадут, и вернуть документы будет не по чему. Откройте
            сайт в обычном окне (или разрешите сайту хранить данные) и
            заполните анкету заново — это безопаснее, чем платить сейчас.
          </div>
        )}
        {deadlinePassed && (
          <div className="doc-note doc-note--err">
            Срок возврата за {draft.year} год истёк 31 декабря{" "}
            {refundDeadlineYear(draft.year)} года: заявление на возврат налоговая
            уже не примет (п. 7 ст. 78 НК). Декларацию мы подготовим, но деньги
            по ней вернуть нельзя. Проверьте год на первом шаге.
          </div>
        )}
        {nothingToRefund && !deadlinePassed && (
          <div className="doc-note doc-note--err">
            По введённым данным возвращать нечего: {zeroReason}. Декларацию мы
            подготовим, но возврата по ней не будет — вернитесь на шаг
            «Проверка» и сверьте суммы.
          </div>
        )}
        {/* Якорь: цена сервиса на фоне суммы возврата клиента. */}
        {calc?.refund > 0 && (
          <div className="doc-note doc-note--ok">
            Вы вернёте <strong>{fmtRub(calc.refund)}</strong> — сервис стоит{" "}
            {fmtRub(selfService.price)}
            {calc.refund >= selfService.price * 20 &&
              ` (меньше ${Math.max(1, Math.round((selfService.price / calc.refund) * 100))}% от возврата)`}
            .
          </div>
        )}
        {/* Продажа: подать декларацию — обязанность, штраф за просрочку. */}
        {calc?.sale && (
          <div className="doc-note doc-note--ok">
            Готовим декларацию с рассчитанным налогом
            {calc.owed > 0 ? <> к уплате <strong>{fmtRub(calc.owed)}</strong></> : null}. Подать
            её — обязанность: за несданную 3-НДФЛ штраф от 1 000 ₽ и 5% за каждый
            месяц. Сервис — {fmtRub(selfService.price)}.
          </div>
        )}
        <div className="wiz__pay-price">{fmtRub(selfService.price)}</div>
        {busy || redirecting ? (
          <div
            role="status"
            style={{ minHeight: 54, display: "flex", alignItems: "center", justifyContent: "center", gap: 10 }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" opacity=".2" strokeWidth="3" />
              <path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
                <animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite" />
              </path>
            </svg>
            Загружаем страницу оплаты…
          </div>
        ) : (
          <button
            type="button"
            className="btn btn--primary btn--lg btn--block"
            onClick={start}
          >
            {waiting ? "Продолжить оплату" : "Оплатить"}
          </button>
        )}
        {waiting && !busy && !redirecting && (
          <p className="wiz__note">
            Если вы уже оплатили, дождитесь подтверждения. Документы откроются
            автоматически. Если касса не открылась, нажмите «Продолжить оплату».
            Новый заказ не создастся.
          </p>
        )}
        {error && <div className="form__error">{error}</div>}
        <p className="wiz__note">
          🛡 Гарантия: если ФНС не примет документы из-за ошибки сервиса —
          исправим бесплатно или вернём {fmtRub(selfService.price)}.
        </p>
        {/* Акцепт конклюдентным действием: оферта считает предоплату
            акцептом (legal.js), здесь это проговаривается пользователю. */}
        <p className="wiz__note">
          Нажимая «Оплатить», вы принимаете условия{" "}
          <Link to="/deklaraciya/oferta">Публичной оферты сервиса</Link> и{" "}
          <Link to="/politika-konfidencialnosti">Политики конфиденциальности</Link>{" "}
          и даёте согласие на обработку персональных данных.
        </p>
        <p className="wiz__note">
          Оплата действует для текущих данных анкеты: одна декларация — один год,
          один человек. Изменение данных после оплаты — новая декларация и новая
          оплата.
        </p>
      </div>

      <p className="wiz__note">
        После оплаты автоматически откроются: декларация 3-НДФЛ (PDF), файл для
        Личного кабинета ФНС (XML)
        {calc?.sale ? " и инструкция по подаче" : " и заявление на возврат"}.
      </p>
    </div>
  );
}
