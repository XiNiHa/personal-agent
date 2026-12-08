import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";
import { accessToken, checkVisible, origin, type Credentials } from "./kis-auth.ts";
import { parse } from "./parse.ts";
import { KisAccount } from "./workspace.ts";

const account = v.optional(KisAccount);
const market = v.picklist(["domestic", "overseas"]);
const date = v.optional(
  v.pipe(
    v.string(),
    v.isoDate(),
    v.check((s) => {
      try {
        return Temporal.PlainDate.from(s).toString() === s;
      } catch {
        return false;
      }
    }),
  ),
);
function args<T extends v.ObjectEntries>(entries: T) {
  return v.pipe(
    v.unknown(),
    v.check((x) => !Array.isArray(x)),
    v.strictObject(entries),
  );
}
const period = v.pipe(
  args({ account, market, from: date, to: date }),
  v.check((x) => !(x.from && x.to && x.from > x.to)),
);
export const kisCall = v.variant("name", [
  v.object({ name: v.literal("kis_holdings"), args: args({ account, market }) }),
  v.object({ name: v.literal("kis_assets"), args: args({ account }) }),
  v.object({ name: v.literal("kis_trades"), args: period }),
  v.object({ name: v.literal("kis_profit"), args: period }),
]);
type Call = v.InferOutput<typeof kisCall>;
type Fields = Record<string, string>;
function section(source: string, name: string, text: Fields, numbers: Fields) {
  return { source, name, text, numbers };
}
type Endpoint = {
  path: string;
  trId: string;
  params: Fields;
  cursor?: 100 | 200;
  sections: ReturnType<typeof section>[];
};
const domestic = "/uapi/domestic-stock/v1/trading/inquire-";
const overseas = "/uapi/overseas-stock/v1/trading/inquire-";
const product = { pdno: "productCode", prdt_name: "productName" };
const trade = {
  ...product,
  ord_dt: "orderDate",
  ord_tmd: "orderTime",
  odno: "orderNumber",
  sll_buy_dvsn_cd_name: "side",
};
const domesticTrades: Endpoint = {
  path: domestic + "daily-ccld",
  trId: "TTTC0081R",
  cursor: 100,
  params: {
    SLL_BUY_DVSN_CD: "00",
    CCLD_DVSN: "01",
    INQR_DVSN: "01",
    INQR_DVSN_3: "00",
    PDNO: "",
    ORD_GNO_BRNO: "",
    ODNO: "",
    INQR_DVSN_1: "",
    EXCG_ID_DVSN_CD: "ALL",
  },
  sections: [
    section("output1", "trades", trade, {
      tot_ccld_qty: "filledQuantity",
      avg_prvs: "averagePrice",
      tot_ccld_amt: "filledAmount",
    }),
  ],
};
export const endpoints: Record<
  | "domesticHoldings"
  | "overseasHoldings"
  | "assets"
  | "domesticTrades"
  | "olderTrades"
  | "overseasTrades"
  | "domesticProfit"
  | "overseasProfit",
  Endpoint
> = {
  domesticHoldings: {
    path: domestic + "balance",
    trId: "TTTC8434R",
    cursor: 100,
    params: {
      AFHR_FLPR_YN: "N",
      OFL_YN: "",
      INQR_DVSN: "02",
      UNPR_DVSN: "01",
      FUND_STTL_ICLD_YN: "N",
      FNCG_AMT_AUTO_RDPT_YN: "N",
      PRCS_DVSN: "00",
    },
    sections: [
      section("output1", "positions", product, {
        hldg_qty: "quantity",
        pchs_avg_pric: "averageCost",
        pchs_amt: "cost",
        prpr: "price",
        evlu_amt: "value",
        evlu_pfls_amt: "unrealisedProfit",
        evlu_pfls_rt: "returnPercent",
      }),
      section(
        "output2",
        "totals",
        {},
        {
          dnca_tot_amt: "cash",
          prvs_rcdl_excc_amt: "cashAfterSettlement",
          pchs_amt_smtl_amt: "cost",
          tot_evlu_amt: "value",
          nass_amt: "netAssets",
          evlu_pfls_smtl_amt: "unrealisedProfit",
        },
      ),
    ],
  },
  overseasHoldings: {
    path: overseas + "present-balance",
    trId: "CTRP6504R",
    // 02 asks for foreign currency here; in the overseas profit inquiry it asks for won.
    params: { WCRC_FRCR_DVSN_CD: "02", NATN_CD: "000", TR_MKET_CD: "00", INQR_DVSN_CD: "00" },
    sections: [
      section(
        "output1",
        "positions",
        { ...product, buy_crcy_cd: "currency", ovrs_excg_cd: "exchange" },
        {
          cblc_qty13: "settledQuantity",
          ccld_qty_smtl1: "quantity",
          avg_unpr3: "averageCost",
          frcr_pchs_amt: "cost",
          ovrs_now_pric1: "price",
          frcr_evlu_amt2: "value",
          evlu_pfls_amt2: "unrealisedProfit",
          evlu_pfls_rt1: "returnPercent",
          bass_exrt: "exchangeRate",
        },
      ),
      section("output2", "cashByCurrency", { crcy_cd: "currency" }, { frcr_dncl_amt_2: "cash" }),
      section(
        "output3",
        "totals",
        {},
        {
          tot_asst_amt: "assetsKrw",
          tot_evlu_pfls_amt: "unrealisedProfitKrw",
          tot_dncl_amt: "cashKrw",
        },
      ),
    ],
  },
  assets: {
    path: domestic + "account-balance",
    trId: "CTRP6548R",
    params: { INQR_DVSN_1: "", BSPR_BF_DT_APLY_YN: "" },
    sections: [
      section(
        "output1",
        "assetClassRows",
        {},
        {
          pchs_amt: "purchaseAmount",
          evlu_amt: "value",
          evlu_pfls_amt: "unrealisedProfit",
          real_nass_amt: "netAssets",
          whol_weit_rt: "weightPercent",
        },
      ),
      section(
        "output2",
        "totals",
        {},
        {
          tot_asst_amt: "assets",
          nass_tot_amt: "netAssets",
          loan_amt_smtl: "loans",
          tot_dncl_amt: "cash",
          ovrs_stck_evlu_amt1: "overseasStocks",
          ovrs_bond_evlu_amt: "overseasBonds",
          cma_evlu_amt: "cashManagementAccount",
          frcr_evlu_tota: "foreignCurrencyValue",
        },
      ),
    ],
  },
  domesticTrades,
  olderTrades: { ...domesticTrades, trId: "CTSC9215R" },
  overseasTrades: {
    path: overseas + "ccnl",
    trId: "TTTS3035R",
    cursor: 200,
    params: {
      PDNO: "%",
      OVRS_EXCG_CD: "%",
      SLL_BUY_DVSN: "00",
      CCLD_NCCS_DVSN: "01",
      SORT_SQN: "DS",
      ORD_DT: "",
      ORD_GNO_BRNO: "",
      ODNO: "",
    },
    sections: [
      section(
        "output",
        "trades",
        { ...trade, tr_crcy_cd: "currency", ovrs_excg_cd: "exchange" },
        { ft_ccld_qty: "filledQuantity", ft_ccld_unpr3: "price", ft_ccld_amt3: "filledAmount" },
      ),
    ],
  },
  domesticProfit: {
    path: domestic + "period-trade-profit",
    trId: "TTTC8715R",
    cursor: 100,
    params: { SORT_DVSN: "01", CBLC_DVSN: "00", PDNO: "" },
    sections: [
      section(
        "output1",
        "profit",
        { ...product, trad_dt: "tradeDate" },
        {
          sll_qty: "soldQuantity",
          sll_amt: "soldAmount",
          rlzt_pfls: "realisedProfit",
          pfls_rt: "returnPercent",
          fee: "fees",
          tl_tax: "taxes",
        },
      ),
      section(
        "output2",
        "totals",
        {},
        { tot_rlzt_pfls: "realisedProfit", tot_fee: "fees", tot_tltx: "taxes" },
      ),
    ],
  },
  overseasProfit: {
    path: overseas + "period-profit",
    trId: "TTTS3039R",
    cursor: 200,
    params: { OVRS_EXCG_CD: "", NATN_CD: "", CRCY_CD: "", PDNO: "", WCRC_FRCR_DVSN_CD: "02" },
    sections: [
      section(
        "output1",
        "profit",
        {
          ovrs_pdno: "productCode",
          ovrs_item_name: "productName",
          trad_day: "tradeDate",
          ovrs_excg_cd: "exchange",
        },
        {
          slcl_qty: "soldQuantity",
          ovrs_rlzt_pfls_amt: "realisedProfitKrw",
          pftrt: "returnPercent",
        },
      ),
      section(
        "output2",
        "totals",
        {},
        { ovrs_rlzt_pfls_tot_amt: "realisedProfitKrw", tot_pftrt: "returnPercent" },
      ),
    ],
  },
};

const single = (endpoint: Endpoint) => [{ endpoint, dates: new URLSearchParams() }];

export function inquiries(call: Call, zone: string, now = Temporal.Now.instant()) {
  switch (call.name) {
    case "kis_assets":
      return single(endpoints.assets);
    case "kis_holdings":
      return single(
        call.args.market === "domestic" ? endpoints.domesticHoldings : endpoints.overseasHoldings,
      );
  }
  const today = now.toZonedDateTimeISO(zone).toPlainDate();
  const to = call.args.to ?? today.toString(),
    from = call.args.from ?? Temporal.PlainDate.from(to).subtract({ days: 29 }).toString();
  if (from > to) throw new Error("KIS start date is after end date");
  function range(endpoint: Endpoint, start = from, end = to) {
    const prefix = endpoint === endpoints.overseasTrades ? "ORD" : "INQR";
    return {
      endpoint,
      dates: new URLSearchParams({
        [prefix + "_STRT_DT"]: start.replaceAll("-", ""),
        [prefix + "_END_DT"]: end.replaceAll("-", ""),
      }),
    };
  }
  if (call.name === "kis_profit")
    return [
      range(call.args.market === "domestic" ? endpoints.domesticProfit : endpoints.overseasProfit),
    ];
  if (call.args.market === "overseas") return [range(endpoints.overseasTrades)];
  const cutoff = today.subtract({ months: 3 });
  const plans = [];
  if (from < cutoff.toString())
    plans.push(
      range(
        endpoints.olderTrades,
        from,
        to < cutoff.toString() ? to : cutoff.subtract({ days: 1 }).toString(),
      ),
    );
  if (to >= cutoff.toString())
    plans.push(
      range(endpoints.domesticTrades, from < cutoff.toString() ? cutoff.toString() : from, to),
    );
  return plans;
}

const maxPages = 10;
const envelope = v.looseObject({
  rt_cd: v.optional(v.string()),
  msg_cd: v.optional(v.string()),
  msg1: v.optional(v.string()),
});
const row = v.record(v.string(), v.unknown());
const rows = v.union([v.array(row), row]);
const amount = v.union([
  v.pipe(v.number(), v.finite()),
  v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/),
    v.transform(Number),
    v.finite(),
  ),
]);
const standardClasses = [
  "Stocks",
  "Funds and money market wraps",
  "Investment management accounts",
  "Bonds",
  "Equity-linked and derivatives-linked securities",
  "Wrap accounts",
  "Trusts",
  "Repurchase agreements and issued notes",
  "Overseas stocks",
  "Overseas bonds",
  "Spot gold",
  "Certificates of deposit and commercial paper",
  "Electronic short-term bonds",
  "Third-party products",
  "Foreign currency electronic short-term bonds",
  "Foreign currency equity-linked and derivatives-linked securities",
  "Foreign currency",
  "Cash deposits",
  "Subscription deposits",
  "Total",
];
const product21Classes = [
  "Beneficiary certificates",
  "Investment management accounts",
  "Bonds",
  "Equity-linked and derivatives-linked securities",
  "Wrap accounts",
  "Trusts",
  "Repurchase agreements",
  "Foreign currency repurchase agreements",
  "Overseas bonds",
  "Certificates of deposit and commercial paper",
  "Electronic short-term bonds",
  "Foreign currency electronic short-term bonds",
  "Foreign currency equity-linked and derivatives-linked securities",
  "Foreign currency valuation",
  "Cash deposits and cash management accounts",
  "Subscription deposits",
  "Total",
];
type Result = Record<string, Record<string, string | number | null>[]>;
function project(body: v.InferOutput<typeof envelope>, endpoint: Endpoint, result: Result) {
  for (const { source, name, text, numbers } of endpoint.sections) {
    const raw = body[source];
    const emptyPositions =
      endpoint === endpoints.overseasHoldings &&
      source === "output1" &&
      (raw === "" || raw === null);
    const where = endpoint.trId + " " + source;
    if (!emptyPositions && !v.is(rows, raw)) throw new Error(where);
    const value = emptyPositions ? [] : parse(rows, raw, "rows");
    const mapped = (Array.isArray(value) ? value : [value]).map((item) => {
      const out: Record<string, string | number | null> = {};
      for (const [key, label] of Object.entries(text)) {
        if (item[key] === undefined) continue;
        if (typeof item[key] !== "string") throw new Error(where + "." + key);
        out[label] = item[key];
      }
      for (const [key, label] of Object.entries(numbers)) {
        if (item[key] === undefined) continue;
        const blank = typeof item[key] === "string" && !item[key].trim();
        if (!blank && !v.is(amount, item[key])) throw new Error(where + "." + key);
        out[label] = blank ? null : parse(amount, item[key], "amount");
      }
      if (!Object.keys(out).length) throw new Error(where);
      return out;
    });
    switch (name) {
      case "totals":
        result[name] = mapped;
        break;
      case "trades":
        (result[name] ??= []).push(
          ...mapped.filter(
            (item) => typeof item.filledQuantity === "number" && item.filledQuantity > 0,
          ),
        );
        break;
      default:
        (result[name] ??= []).push(...mapped);
    }
  }
}

export async function readKis(
  call: Call,
  zone: string,
  auth: Credentials,
  dir: string,
  signal?: AbortSignal,
  send = fetch,
) {
  const plans = inquiries(call, zone);
  let token = await accessToken(dir, auth, send);
  const tokens = new Set([token]);
  async function requestPage(url: URL, endpoint: Endpoint, page: number) {
    let refreshed = false,
      waited = false;
    let body, response;
    for (;;) {
      try {
        const timeout = AbortSignal.timeout(30_000);
        response = await send(url, {
          method: "GET",
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: {
            "content-type": "application/json; charset=utf-8",
            authorization: "Bearer " + token,
            appkey: auth.appkey,
            appsecret: auth.appsecret,
            custtype: "P",
            tr_id: endpoint.trId,
            tr_cont: page ? "N" : "",
          },
        });
      } catch {
        throw new Error("KIS inquiry failed");
      }
      try {
        body = parse(envelope, await response.json(), "KIS response");
      } catch {
        throw new Error("Invalid KIS response (HTTP " + response.status + ")");
      }
      if (response.ok && body.rt_cd === "0")
        return {
          body,
          continuation: parse(
            v.nullable(v.string()),
            response.headers.get("tr_cont"),
            "continuation",
          ),
        };
      const prefix = `KIS inquiry failed (HTTP ${response.status}) ${body.msg_cd ?? ""}`;
      const reason = body.msg1 ?? "";
      checkVisible(prefix + " " + reason, auth, tokens);
      switch (body.msg_cd) {
        case "EGW00123":
          if (!refreshed) {
            refreshed = true;
            token = await accessToken(dir, auth, send, token);
            tokens.add(token);
            continue;
          }
          break;
        case "EGW00215":
        case "EGW00201":
          if (!waited) {
            waited = true;
            await delay(1000, undefined, { signal });
            continue;
          }
      }
      throw new Error(prefix + " " + reason.slice(0, 300));
    }
  }
  const result: Result = {};
  let more = false;
  for (const { endpoint, dates } of plans) {
    const url = new URL(origin + endpoint.path);
    url.search = new URLSearchParams({
      ...endpoint.params,
      CANO: auth.cano,
      ACNT_PRDT_CD: auth.product,
    }).toString();
    for (const [key, value] of dates) url.searchParams.set(key, value);
    const cursors = endpoint.cursor
      ? ["FK", "NK"].map((key) => "CTX_AREA_" + key + endpoint.cursor)
      : [];
    for (const key of cursors) url.searchParams.set(key, "");
    for (let page = 0; page < maxPages; page++) {
      const { body, continuation } = await requestPage(url, endpoint, page);
      try {
        project(body, endpoint, result);
        if (continuation !== "M" && continuation !== "F") break;
        if (page === maxPages - 1) {
          more = true;
          break;
        }
        for (const key of cursors) {
          const next = body[key.toLowerCase()];
          if (typeof next !== "string") throw new Error(endpoint.trId + " " + key.toLowerCase());
          url.searchParams.set(key, next);
        }
      } catch (error) {
        // What is thrown above names the transaction and the field that could not be read.
        throw new Error(
          "Invalid KIS inquiry data" + (error instanceof Error ? ": " + error.message : ""),
          { cause: error },
        );
      }
    }
  }
  let layoutNotice;
  if (result.assetClassRows?.length) {
    const classes = auth.product === "21" ? product21Classes : standardClasses;
    if (result.assetClassRows.length === classes.length && !more) {
      result.assetClassRows.forEach((item, index) => {
        item.assetClass = classes[index];
      });
    } else
      layoutNotice =
        "The brokerage returned an unfamiliar asset-class layout. Row order is preserved and class labels are unavailable.";
  }
  const visible = { ...result, more, ...(layoutNotice && { layoutNotice }) };
  checkVisible(JSON.stringify(visible), auth, tokens);
  return visible;
}
