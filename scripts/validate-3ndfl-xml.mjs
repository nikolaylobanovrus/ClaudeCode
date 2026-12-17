// Офлайн-проверка XML-декларации против официальных XSD-схем ФНС.
// Схемы кладут в docs/fns-schemas/3ndfl-<год>.xsd (см. README там же).
// Запуск: npm run validate:xml
//
// Скрипт генерирует тестовую декларацию за каждый год ТЕМ ЖЕ кодом, что и
// сайт (src/lib/ndfl/xml3ndfl.js), и валидирует её через `xmllint --schema`.
// Годы без схемы пропускаются с явным сообщением.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDeclarationXml } from "../src/lib/ndfl/xml3ndfl.js";
import { buildDeclarationModel } from "../src/lib/ndfl/model.js";
import { YEARS, SALE_YEARS, MIXED_YEARS } from "../src/lib/ndfl/refs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemaDir = join(root, "docs", "fns-schemas");

// Полный черновик со всеми вычетами — чтобы в XML появились все листы
// (Приложения 1, 5, 7), которые должна покрыть схема.
const sampleDraft = (year) => ({
  year,
  types: ["kvartira", "ipoteka", "lechenie", "obuchenie", "iis", "strahovanie", "sport", "deti", "sberezheniya"],
  personal: {
    lastName: "Иванов", firstName: "Пётр", middleName: "Сергеевич",
    inn: "500100732259", birthDate: "1985-04-12", birthPlace: "г. Челябинск",
    passportSeries: "7512", passportNumber: "123456", passportDate: "2012-05-20",
    passportIssuer: "ОУФМС России по Челябинской обл.", phone: "+7 (912) 000-00-00",
    oktmo: "75701000", ifns: "7447",
  },
  incomes: [
    { name: "ООО «Ромашка»", inn: "7420010847", kpp: "741501001", oktmo: "75701000", income: "1200000", withheld: "156000" },
  ],
  property: { address: "г. Челябинск, ул. Ленина, д. 1, кв. 2", cadastral: "74:36:0000000:1234", cost: "2500000", dateAct: "", dateReg: "2024-03-15", priorDeduction: "", interestPaid: "250000", priorInterest: "" },
  // Двое детей, у одного инвалидность, часть вычета уже дал работодатель —
  // чтобы в XML появились строки 030/050/070/080 и не пустой РасчВычСтанд.
  standard: {
    children: [{ order: "1", disabled: false }, { order: "2", disabled: true }],
    singleParent: false, providedByAgent: "8000", months: "4",
  },
  socialProvided: { byAgent: "5000", simplified: "" },
  medical: { ordinary: "60000", expensive: "0" },
  education: { self: "40000", children: [{ amount: "50000" }] },
  // Реквизиты договоров заполнены намеренно: без них не появляется лист
  // «Расчёт к Приложению 5» (элемент ВычСоцИнв219), а именно он покрывает
  // строки 160 и 210 Приложения 5.
  iis: {
    contribution: "100000",
    brokerName: "АО «Брокер»", brokerInn: "7710140679", brokerKpp: "771001001",
    contractDate: "2023-02-10", contractNumber: "ИИС-123456", openDate: "2023-02-12",
  },
  insurance: {
    amount: "50000",
    insurerName: "ООО «СК Жизнь»", insurerInn: "7702070139", insurerKpp: "770201001",
    contractDate: "2020-05-14", contractNumber: "Ж-987654",
  },
  sport: { amount: "30000" },
  // Долгосрочные сбережения (ст. 219.2): все три вида договора сразу, чтобы в
  // РасчВычСбер появились строки 235 (пп. 1, НПО), 240 (пп. 2, ПДС) и 255
  // (пп. 5, страхование жизни от 10 лет). Строка 250 (ИИС) приходит из блока
  // iis — там это отдельный сценарий с newAccount: true.
  savings: {
    contracts: [
      { kind: "npo", name: "АО НПФ «Достойное будущее»", inn: "7725039953", kpp: "772501001",
        date: "2025-01-15", number: "НПО-1001", amount: "60000" },
      { kind: "pds", name: "АО НПФ «Достойное будущее»", inn: "7725039953", kpp: "772501001",
        date: "2025-02-20", number: "ПДС-2002", amount: "80000" },
      { kind: "life10", name: "ООО «СК Жизнь»", inn: "7702070139", kpp: "770201001",
        date: "2025-03-05", number: "ЖС-3003", amount: "40000" },
    ],
    byAgent: "10000", simplified: "5000",
  },
  bank: { bik: "047501711", account: "40702810007710002545" },
  exempt: { matPom: "", pensContrib: "" },
  order: null,
});

function checkXmllint() {
  try {
    execFileSync("xmllint", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

if (!checkXmllint()) {
  console.error("✗ Не найден xmllint (пакет libxml2-utils). Установите его и повторите.");
  process.exit(2);
}

// Вариации Приложения 7: квартира-собственник (по умолчанию) и жилой дом
// с участком у супруга-пенсионера — покрывают КодНаимОб, ПризнакНП
// (пенсионные коды) и СпособПриобр.
const scenarios = [
  { tag: "квартира", patch: {} },
  {
    tag: "квартира, с кадастровым номером (2022–2023)",
    patch: {},
    minYear: 2022,
    maxYear: 2023,
    must: ['КодНомерОб="1"', 'НомерОб="74:36:0000000:1234"'],
    mustNot: ['КодНомерОб="2"', "СведМНОб="],
  },
  {
    tag: "квартира, без кадастрового номера (2022–2023)",
    patch: { cadastral: "" },
    minYear: 2022,
    maxYear: 2023,
    must: ['КодНомерОб="2"', 'СведМНОб="г. Челябинск, ул. Ленина, д. 1, кв. 2"'],
    mustNot: [' НомерОб="', 'КодНомерОб="4"'],
  },
  {
    tag: "дом, супруг-пенсионер",
    patch: { objectKind: "houseLand", owner: "spouse", pensioner: true, buildMethod: "new" },
  },
  // Уточнённая декларация: НомКорр="1" на титуле (остальное идентично).
  { tag: "квартира, уточнёнка (НомКорр=1)", patch: {}, correction: 1 },
  // С формы за 2024 год паспорт и дата рождения не обязательны при ИНН
  // (choice ИННФЛ|СведФЛ в XSD) — анкета разрешает пропуск, XML обязан пройти.
  { tag: "квартира, без паспорта (ИНН указан)", patch: {}, noPassport: true, minYear: 2024 },
  // ИИС, открытый с 2024 года: взносы уходят не в инвестиционный вычет
  // (строка 210, ст. 219.1), а в вычет на долгосрочные сбережения — строка 250
  // и атрибут ВычСбер3.1.219.2. Разные ветки кода, обе должны пройти схему.
  // Декларация БЕЗ единого социального вычета: только дети. Лист «Приложение 5»
  // раньше в такой не попадал вовсе — Раздел 2 уменьшал базу, а подтверждения
  // не было ни на бумаге, ни в XML. Проверяем, что лист на месте.
  {
    tag: "только дети, без соцвычетов",
    patch: {},
    apply: (d) => { d.types = ["deti"]; },
  },
  // То же для долгосрочных сбережений: свой раздел на том же листе.
  {
    tag: "только сбережения, без соцвычетов",
    patch: {},
    minYear: 2025,
    apply: (d) => { d.types = ["sberezheniya"]; },
  },
  {
    tag: "ИИС с 2024 года (вычет 219.2)",
    patch: {},
    minYear: 2024,
    apply: (d) => { d.iis.newAccount = true; },
  },
  // Вычет, часть которого уже получена за прошлые годы. Строки 100 и 110
  // Приложения 7 мы печатали на бумаге, а в XML не выгружали — файл и
  // распечатка расходились, и в файле остаток выглядел ничем не обоснованным.
  //
  // Проверяем в обе стороны: ВычНовЗачПред есть во всех схемах, а
  // ВычПроцЗачПред появился только с 2024 года — за 2022–2023 его писать
  // нельзя, иначе личный кабинет отвергнет файл по схеме.
  // Доходы, не подлежащие налогообложению (Приложение 4). Элемент
  // ДоходОсвПрев обязан стоять между ПрофНалВыч и ВычСтандСоц — порядок в
  // sequence схема проверяет, и перестановка валит файл.
  {
    tag: "необлагаемые доходы (Приложение 4)",
    patch: {},
    must: ["ДоходОсвПрев", "МатПомРаб", "ДопСВПенс", "ДохНеНалОбщ"],
    apply: (d) => {
      d.exempt = { matPom: "4000", pensContrib: "12000" };
    },
  },
  {
    tag: "вычет частично получен ранее",
    patch: { priorDeduction: "800000", priorInterest: "120000" },
    must: ["ВычНовЗачПред"],
    mustFrom: { 2024: ["ВычПроцЗачПред"] },
    mustNotBefore: { 2024: ["ВычПроцЗачПред"] },
  },
];

// Продажа имущества (Приложение 6, налог к уплате): проверяем для лет из
// SALE_YEARS. Черновик без зарплаты и вычетов — чистая продажа авто.
const saleScenarios = [
  { tag: "продажа авто, вычет 250к", sale: { kind: "auto", price: "600000", deductionKind: "standard", buyerName: "Петров Пётр Петрович", buyerInn: "" } },
  { tag: "продажа авто, расходы", sale: { kind: "auto", price: "600000", deductionKind: "expenses", expenses: "550000", buyerName: "Петров Пётр Петрович", buyerInn: "500100732259" } },
  // Недвижимость: (1) доход по цене договора (договор ≥ кадастр × 0,7),
  // (2) доход по кадастру (кадастр × 0,7 > договор) — разные коды Прил. 1.
  { tag: "продажа квартиры, доход по договору", sale: { kind: "realty", objectKind: "flat", cadastralNumber: "74:36:0000000:1234", cadastralValue: "3000000", price: "4000000", saleDate: `${2025}-06-10`, acquireDate: "2023-01-10", realtyBasis: "purchase", deductionKind: "standard", buyerName: "Петров Пётр Петрович", buyerInn: "" } },
  { tag: "продажа дома, доход по кадастру", sale: { kind: "realty", objectKind: "house", cadastralNumber: "74:36:0000000:5678", cadastralValue: "8000000", price: "3000000", saleDate: `${2025}-06-10`, acquireDate: "2023-01-10", realtyBasis: "purchase", deductionKind: "expenses", expenses: "2000000", buyerName: "Петров Пётр Петрович", buyerInn: "500100732259" } },
];
// Несколько объектов за год: вычет 250 000 / 1 000 000 — ГОДОВОЙ и общий на
// класс имущества, а не на каждую продажу. Проверяем и это, и то, что в
// Приложении 1 источник дохода появляется на каждый объект.
const multiScenario = {
  tag: "жильё, гараж и две машины",
  sales: [
    { kind: "auto", price: "400000", deductionKind: "standard", buyerName: "Петров Пётр Петрович", buyerInn: "" },
    { kind: "auto", price: "500000", deductionKind: "expenses", expenses: "450000", buyerName: "Сидоров Иван Иванович", buyerInn: "" },
    { kind: "realty", objectKind: "flat", cadastralNumber: "74:36:0000000:1", cadastralValue: "5000000", price: "3000000", acquireDate: "2022-01-10", realtyBasis: "purchase", deductionKind: "standard", buyerName: "Кузнецова Анна Ивановна", buyerInn: "" },
    { kind: "realty", objectKind: "garage", cadastralNumber: "74:36:0000000:2", cadastralValue: "600000", price: "800000", acquireDate: "2023-01-10", realtyBasis: "purchase", deductionKind: "standard", buyerName: "Кузнецова Анна Ивановна", buyerInn: "" },
  ],
  // Три независимых лимита (пп. 1 п. 2 ст. 220):
  //   жильё      3 500 000 (по кадастру)            → вычет 1 000 000
  //   гараж        800 000                          → свои 250 000
  //   движимое     400 000 + 500 000                → ещё 250 000 + расходы 450 000
  // Итого доход 5 200 000, вычетов 1 950 000.
  expect: { taxable: 5200000, deduction: 1950000, sources: 4 },
};
const multiDraft = (year) => ({
  year,
  types: ["prodazha_auto", "prodazha_realty"],
  personal: sampleDraft(year).personal,
  incomes: [],
  sales: multiScenario.sales.map((s) => ({ ...s, saleDate: `${year}-06-10` })),
});

const saleDraft = (year, sale) => ({
  year,
  types: [sale.kind === "realty" ? "prodazha_realty" : "prodazha_auto"],
  personal: sampleDraft(year).personal,
  incomes: [],
  // saleDate завязан на отчётный год — подставляем текущий год сценария.
  sale: { ...sale, saleDate: sale.saleDate ? `${year}-06-10` : sale.saleDate },
});

// Комбинированная декларация: продажа + вычет за один год. Проверяем годы из
// MIXED_YEARS — там, где форма разводит налоговые базы (зарплата «01», доход
// от продажи «02»). Черновик берём полный (все вычеты) и добавляем продажу:
// в XML должны появиться ДВА блока Раздела 1 с разными КБК, ДВЕ НалБаза и
// оба источника дохода в Приложении 1.
const mixedScenarios = [
  {
    tag: "вычеты + продажа авто",
    sale: { kind: "auto", price: "600000", deductionKind: "standard", buyerName: "Петров Пётр Петрович", buyerInn: "" },
  },
  {
    tag: "вычеты + продажа квартиры",
    sale: { kind: "realty", objectKind: "flat", cadastralNumber: "74:36:0000000:1234", cadastralValue: "3000000", price: "4000000", acquireDate: "2023-01-10", realtyBasis: "purchase", deductionKind: "standard", buyerName: "Петров Пётр Петрович", buyerInn: "" },
  },
];
const mixedDraft = (year, sale) => {
  const d = sampleDraft(year);
  return {
    ...d,
    types: [...d.types, sale.kind === "realty" ? "prodazha_realty" : "prodazha_auto"],
    sale: { ...sale, saleDate: `${year}-06-10` },
  };
};

const tmp = mkdtempSync(join(tmpdir(), "ndfl-xml-"));
// КБК (строка 020 Раздела 1) схемой не проверяется: оба кода формально
// валидны, а разносятся налоговой по-разному. Возврат — налог, удержанный
// агентом (...02010), продажа — налог, который человек платит сам по
// ст. 228 (...02030). Проверяем явно, иначе подмена кода пройдёт незаметно.
const KBK_EXPECT = {
  refund: ["18210102010011000110"],
  sale: ["18210102030011000110"],
  // Комбинированная: сначала блок уплаты (ст. 228), затем блок возврата.
  mixed: ["18210102030011000110", "18210102010011000110"],
};
function checkKbk(bytes, kind, label) {
  const text = Buffer.from(bytes).toString("latin1");
  const found = text.match(/182101020\d{11}/g) || [];
  const want = KBK_EXPECT[kind];
  if (found.length === want.length && want.every((k, i) => found[i] === k)) return true;
  console.log(`✗ ${label}: КБК [${found.join(", ") || "не найдено"}], ожидалось [${want.join(", ")}]`);
  return false;
}

// Проверка «покрытие не пустое». Схема молчит, если элемента просто нет, —
// а трижды за разработку выходило так, что новый код не срабатывал вовсе,
// потому что в тестовом черновике не было нужных данных. Поэтому для базового
// сценария явно требуем присутствия элементов, ради которых он и собран.
const MUST_CONTAIN = {
  2022: ["РасчВычСтанд", "ВычСоцИнв219", "РасчИнвВыч"],
  2023: ["РасчВычСтанд", "ВычСоцИнв219", "РасчИнвВыч"],
  // За 2024 вычет на долгосрочные сбережения уже есть, но только по пп. 2 и 3.
  2024: ["РасчВычСтанд", "ВычСоцИнв219", "РасчИнвВыч", "РасчВычСбер"],
  // За 2025 добавились подпункты 1 и 5 статьи 219.2 (строки 235 и 255).
  2025: ["РасчВычСтанд", "ВычСоцИнв219", "РасчИнвВыч", "РасчВычСбер",
         "ВычСбер1.1.219.2", "ВычСбер2.1.219.2", "ВычСбер5.1.219.2",
         // Каждый договор долгосрочных сбережений — свой блок «Расчёта к
         // Приложению 5»: код 1 (НПО), 4 (ПДС), 5 (страхование жизни, пп. 5).
         'ВидДоговор="1"', 'ВидДоговор="3"', 'ВидДоговор="4"', 'ВидДоговор="5"'],
};
// Ручная перекодировка UTF-8 → windows-1251: файл выгружается в 1251, и
// искать в нём русские имена элементов нужно в той же кодировке.
function cp1251(str) {
  return [...str]
    .map((ch) => {
      const c = ch.codePointAt(0);
      if (c < 0x80) return ch;
      if (c === 0x401) return String.fromCharCode(0xa8); // Ё
      if (c === 0x451) return String.fromCharCode(0xb8); // ё
      if (c >= 0x410 && c <= 0x44f) return String.fromCharCode(c - 0x410 + 0xc0);
      return ch;
    })
    .join("");
}
function checkContains(bytes, year, label) {
  const text = Buffer.from(bytes).toString("latin1");
  const missing = (MUST_CONTAIN[year] || []).filter((name) => !text.includes(cp1251(name)));
  if (!missing.length) return true;
  console.log(`✗ ${label}: в XML нет элементов ${missing.join(", ")} — сценарий их не задействовал`);
  return false;
}

let anySchema = false;
let failed = 0;

// Без кадастрового номера адрес обязателен для старых форматов.
// Проверяем, что генератор не создаёт заведомо неполный XML.
{
  const draft = sampleDraft(2023);
  draft.property = { ...draft.property, cadastral: "", address: "" };
  try {
    buildDeclarationXml(buildDeclarationModel(draft));
    failed++;
    console.log("✗ 2023 (нет кадастрового номера и адреса): генератор должен остановиться");
  } catch (e) {
    if (!String(e.message).includes("укажите адрес объекта недвижимости или кадастровый номер")) {
      failed++;
      console.log(`✗ 2023 (нет кадастрового номера и адреса): неожиданная ошибка: ${e.message}`);
    } else {
      console.log("✓ 2023 (нет кадастрового номера и адреса): генератор корректно запросил адрес");
    }
  }
}

for (const year of [...YEARS].sort((a, b) => a - b)) {
  const schema = join(schemaDir, `3ndfl-${year}.xsd`);
  if (!existsSync(schema)) {
    console.log(`• ${year}: схема не найдена (docs/fns-schemas/3ndfl-${year}.xsd) — пропуск`);
    continue;
  }
  anySchema = true;
  for (const sc of scenarios) {
    if (sc.minYear && year < sc.minYear) continue;
    if (sc.maxYear && year > sc.maxYear) continue;
    const draft = sampleDraft(year);
    Object.assign(draft.property, sc.patch);
    if (sc.correction) draft.correction = sc.correction;
    if (sc.apply) sc.apply(draft);
    if (sc.noPassport)
      Object.assign(draft.personal, {
        birthDate: "", birthPlace: "", passportSeries: "",
        passportNumber: "", passportDate: "", passportIssuer: "",
      });
    const model = buildDeclarationModel(draft);
    const { filename, bytes } = buildDeclarationXml(model);
    const xmlPath = join(tmp, `${scenarios.indexOf(sc)}-${filename}`);
    writeFileSync(xmlPath, bytes); // байты в windows-1251, как для ЛК ФНС
    if (!checkKbk(bytes, "refund", `${year} (${sc.tag})`)) failed++;
    // Полноту проверяем на базовом сценарии: остальные — его вариации.
    if (sc.tag === "квартира" && !checkContains(bytes, year, `${year} (${sc.tag})`)) failed++;
    // Точечные требования сценария: что обязано быть в XML и чего в нём быть
    // не должно. Без этого сценарий мог бы «проходить схему», не задействовав
    // проверяемый код вовсе.
    {
      const text = Buffer.from(bytes).toString("latin1");
      const want = [
        ...(sc.must || []),
        ...Object.entries(sc.mustFrom || {}).flatMap(([y, ns]) => (year >= Number(y) ? ns : [])),
      ];
      const unwanted = [
        ...(sc.mustNot || []),
        ...Object.entries(sc.mustNotBefore || {}).flatMap(([y, ns]) =>
          year < Number(y) ? ns : []
        ),
      ];
      for (const name of want)
        if (!text.includes(cp1251(name))) {
          failed++;
          console.log(`✗ ${year} (${sc.tag}): в XML нет ${name}`);
        }
      for (const name of unwanted)
        if (text.includes(cp1251(name))) {
          failed++;
          console.log(`✗ ${year} (${sc.tag}): в XML есть ${name}, которого нет в схеме этого года`);
        }
    }
    try {
      execFileSync("xmllint", ["--noout", "--schema", schema, xmlPath], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      console.log(`✓ ${year} (${sc.tag}): OK — XML соответствует схеме ФНС`);
    } catch (e) {
      failed++;
      console.log(`✗ ${year} (${sc.tag}): XML НЕ прошёл схему:`);
      console.log(String(e.stderr || e.message).trim().split("\n").map((l) => "    " + l).join("\n"));
    }
  }
  if (SALE_YEARS.includes(year)) {
    const model = buildDeclarationModel(multiDraft(year));
    const { filename, bytes } = buildDeclarationXml(model);
    const xmlPath = join(tmp, `multi-${filename}`);
    writeFileSync(xmlPath, bytes);
    const label = `${year} (${multiScenario.tag})`;
    if (!checkKbk(bytes, "sale", label)) failed++;
    const text = Buffer.from(bytes).toString("latin1");
    const sources = (text.match(/<\xc4\xee\xf5\xee\xe4\xc8\xf1\xf2\xd0\xd4 /g) || []).length;
    const e = multiScenario.expect;
    if (model.sale.taxable !== e.taxable || model.sale.deduction !== e.deduction || sources !== e.sources) {
      failed++;
      console.log(
        `✗ ${label}: доход ${model.sale.taxable} (ждали ${e.taxable}), ` +
          `вычет ${model.sale.deduction} (ждали ${e.deduction}), ` +
          `источников ${sources} (ждали ${e.sources})`
      );
    }
    try {
      execFileSync("xmllint", ["--noout", "--schema", schema, xmlPath], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      console.log(`✓ ${label}: OK — XML соответствует схеме ФНС`);
    } catch (err) {
      failed++;
      console.log(`✗ ${label}: XML НЕ прошёл схему:`);
      console.log(String(err.stderr || err.message).trim().split("\n").map((l) => "    " + l).join("\n"));
    }
  }
  if (MIXED_YEARS.includes(year)) {
    for (const [i, sc] of mixedScenarios.entries()) {
      const model = buildDeclarationModel(mixedDraft(year, sc.sale));
      const { filename, bytes } = buildDeclarationXml(model);
      const xmlPath = join(tmp, `m${i}-${filename}`);
      writeFileSync(xmlPath, bytes);
      if (!checkKbk(bytes, "mixed", `${year} (${sc.tag})`)) failed++;
      // Схема схемой, но смысл комбинированной декларации — две налоговые
      // базы и оба источника дохода. Проверяем явно: если сборка снова
      // схлопнется в «или-или», xmllint этого не заметит.
      const text = Buffer.from(bytes).toString("latin1");
      const bases = (text.match(/<\xcd\xe0\xeb\xc1\xe0\xe7\xe0 /g) || []).length;
      const sources = (text.match(/<\xc4\xee\xf5\xee\xe4\xc8\xf1\xf2\xd0\xd4 /g) || []).length;
      if (bases !== 2 || sources !== 2) {
        failed++;
        console.log(`✗ ${year} (${sc.tag}): налоговых баз ${bases} (нужно 2), источников дохода ${sources} (нужно 2)`);
      }
      try {
        execFileSync("xmllint", ["--noout", "--schema", schema, xmlPath], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        console.log(`✓ ${year} (${sc.tag}): OK — XML соответствует схеме ФНС`);
      } catch (e) {
        failed++;
        console.log(`✗ ${year} (${sc.tag}): XML НЕ прошёл схему:`);
        console.log(String(e.stderr || e.message).trim().split("\n").map((l) => "    " + l).join("\n"));
      }
    }
  }
  if (SALE_YEARS.includes(year)) {
    for (const [i, sc] of saleScenarios.entries()) {
      const model = buildDeclarationModel(saleDraft(year, sc.sale));
      const { filename, bytes } = buildDeclarationXml(model);
      const xmlPath = join(tmp, `s${i}-${filename}`);
      writeFileSync(xmlPath, bytes);
      if (!checkKbk(bytes, "sale", `${year} (${sc.tag})`)) failed++;
      try {
        execFileSync("xmllint", ["--noout", "--schema", schema, xmlPath], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        console.log(`✓ ${year} (${sc.tag}): OK — XML соответствует схеме ФНС`);
      } catch (e) {
        failed++;
        console.log(`✗ ${year} (${sc.tag}): XML НЕ прошёл схему:`);
        console.log(String(e.stderr || e.message).trim().split("\n").map((l) => "    " + l).join("\n"));
      }
    }
  }
}

rmSync(tmp, { recursive: true, force: true });

if (!anySchema) {
  console.log(
    "\nНи одной XSD-схемы нет — положите их в docs/fns-schemas/ (см. README там же)."
  );
  console.log("Проверять нечего; XML остаётся в статусе «бета».");
  process.exit(0);
}
if (failed) {
  console.log(`\nНе прошло проверку годов: ${failed}. XML остаётся «бета» до исправления.`);
  process.exit(1);
}
console.log("\nВсе доступные годы прошли схему ФНС. Можно снять «бета» (см. docs/fns-schemas/README.md).");
