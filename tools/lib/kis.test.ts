import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as v from "valibot";
import { accessToken, origin } from "./kis-auth.ts";
import { endpoints, inquiries, kisCall, readKis } from "./kis-api.ts";
import { parse } from "./parse.ts";

const auth = {
  appkey: "fixture-app-key",
  appsecret: 'fixture-"secret',
  cano: "00000001",
  product: "90",
};
const grant = (token: string) => Response.json({ access_token: token, expires_in: 86400 });
async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "kis-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "cache");
}
test("coalesces issuance, reads a private disk cache and refreshes after expiry", async (t) => {
  const dir = await setup(t);
  let issued = 0;
  const send: typeof fetch = async (url, init) => {
    assert.equal(String(url), origin + "/oauth2/tokenP");
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(String(init.body)), {
      grant_type: "client_credentials",
      appkey: auth.appkey,
      appsecret: auth.appsecret,
    });
    return grant("grant-" + ++issued);
  };
  const read = () => accessToken(dir, auth, send);
  assert.deepEqual(await Promise.all([read(), read()]), ["grant-1", "grant-1"]);
  const [name] = await readdir(dir);
  assert.match(name, /^[a-f0-9]{64}$/);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  const file = join(dir, name);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await writeFile(
    file,
    JSON.stringify({ token: "external-token", expires: Date.now() + 86400_000 }),
  );
  assert.equal(await read(), "external-token");
  await writeFile(file, JSON.stringify({ token: "external-token", expires: Date.now() }));
  assert.equal(await read(), "grant-2");
  assert.equal(
    await accessToken(
      dir,
      auth,
      async () => {
        await writeFile(
          file,
          JSON.stringify({ token: "concurrent-token", expires: Date.now() + 86400_000 }),
        );
        return Response.json({ error_code: "EGW00133" }, { status: 403 });
      },
      "grant-2",
    ),
    "concurrent-token",
  );
});

const holdings = { name: "kis_holdings", args: { market: "domestic" } } as const;
const position = { pdno: "000042", prdt_name: "예시 종목", hldg_qty: "2", ignored: "hidden" };
const balance = { rt_cd: "0", output1: [position], output2: [{ nass_amt: "-1.50" }] };
test("continues sequentially, projects only named fields and caps pages", async (t) => {
  const dir = await setup(t);
  let pages = 0;
  const result = await readKis(holdings, "UTC", auth, dir, undefined, async (url, init) => {
    if (init?.method === "POST") return grant("valid-token");
    const query = new URL(url.toString()).searchParams;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("tr_cont"), pages ? "N" : "");
    assert.equal(query.get("CTX_AREA_NK100"), pages ? String(pages) : "");
    assert.equal(query.get("CTX_AREA_FK100"), pages ? "filter" : "");
    pages++;
    return Response.json(
      { ...balance, ctx_area_fk100: "filter", ctx_area_nk100: String(pages) },
      { headers: { tr_cont: "M" } },
    );
  });
  assert.equal(pages, 10);
  assert.deepEqual(result, {
    positions: Array.from({ length: 10 }, () => ({
      productCode: "000042",
      productName: "예시 종목",
      quantity: 2,
    })),
    totals: [{ netAssets: -1.5 }],
    more: true,
  });
});
test("retries an expired token once and a request rate error once", async (t) => {
  const dir = await setup(t);
  const run = async (code: string) => {
    let posts = 0,
      gets = 0;
    await assert.rejects(
      readKis(holdings, "UTC", auth, dir, undefined, async (_url, init) => {
        if (init?.method === "POST") return grant("valid-" + ++posts);
        gets++;
        return Response.json({ rt_cd: "1", msg_cd: code, msg1: "fixture" }, { status: 403 });
      }),
      new RegExp("HTTP 403.*" + code),
    );
    assert.equal(gets, 2);
    return posts;
  };
  assert.equal(await run("EGW00123"), 2);
  assert.equal(await run("EGW00201"), 0);
});
test("sanitises HTTP and transport errors and rejects leaked credentials in values and error messages", async (t) => {
  const dir = await setup(t);
  const token = "fixture-token";
  const run = (reply: () => Response) =>
    readKis(holdings, "UTC", auth, dir, undefined, async (_url, init) =>
      init?.method === "POST" ? grant(token) : reply(),
    );
  for (const secret of [auth.appkey, auth.appsecret, auth.cano, token]) {
    await assert.rejects(
      run(() => Response.json({ ...balance, output1: [{ prdt_name: secret }] })),
      { message: "KIS returned sensitive data" },
    );
    await assert.rejects(
      run(() => Response.json({ rt_cd: "1", msg1: "x".repeat(301) + secret })),
      { message: "KIS returned sensitive data" },
    );
  }
  await assert.rejects(
    run(() => Response.json({ rt_cd: "9", msg_cd: "ERR", msg1: "x".repeat(400) })),
    { message: "KIS inquiry failed (HTTP 200) ERR " + "x".repeat(300) },
  );
  await assert.rejects(
    run(() => {
      throw Error(auth.cano);
    }),
    { message: "KIS inquiry failed" },
  );
  await assert.rejects(
    run(() => new Response(auth.cano, { status: 500 })),
    /HTTP 500/,
  );
});

test("validates real calendar dates and splits recent and older executions at local midnight", () => {
  const now = Temporal.Instant.from("2024-05-30T16:00:00Z");
  const plan = (args: object) =>
    inquiries(
      parse(kisCall, { name: "kis_trades", args: { market: "domestic", ...args } }, "args"),
      "Asia/Seoul",
      now,
    ).map(({ endpoint, dates }) => [endpoint.trId, ...dates.values()]);
  assert.deepEqual(plan({}), [["TTTC0081R", "20240502", "20240531"]]);
  assert.deepEqual(plan({ from: "2024-02-28", to: "2024-03-01" }), [
    ["CTSC9215R", "20240228", "20240228"],
    ["TTTC0081R", "20240229", "20240301"],
  ]);
  for (const args of [
    { from: "2023-02-29" },
    { from: "2024-05-01", to: "2024-04-01" },
    { from: "2024-4-1" },
  ])
    assert.throws(() => plan(args));
  assert.equal(v.is(kisCall, { name: "kis_assets", args: [] }), false);
});

test("every transaction is an inquiry and the token grant is the only POST", async (t) => {
  const dir = await setup(t);
  const seen = new Set<string>();
  for (const name of ["kis_assets", "kis_holdings", "kis_profit", "kis_trades"])
    for (const market of ["domestic", "overseas"]) {
      const args =
        name === "kis_assets"
          ? {}
          : { market, ...(name === "kis_trades" ? { from: "2020-01-01" } : {}) };
      await readKis(
        parse(kisCall, { name, args }, "call"),
        "UTC",
        auth,
        dir,
        undefined,
        async (url, init) => {
          const path = new URL(String(url));
          assert.equal(path.origin, origin);
          assert.equal(init?.redirect, "error");
          if (init?.method === "POST") {
            assert.equal(path.pathname, "/oauth2/tokenP");
            return grant("fixture-token");
          }
          assert.equal(init?.method, "GET");
          const id = new Headers(init.headers).get("tr_id")!;
          assert.match(id, /R$/);
          const ep = Object.values(endpoints).find((entry) => entry.trId === id)!;
          assert.equal(path.pathname, ep.path);
          seen.add(id);
          return Response.json({ rt_cd: "0", output: [], output1: [], output2: [], output3: [] });
        },
      );
    }
  assert.deepEqual(
    [...seen].toSorted(),
    Object.values(endpoints)
      .map((ep) => ep.trId)
      .toSorted(),
  );
});

test("labels documented asset layouts and preserves unfamiliar rows without assigning classes", async (t) => {
  const dir = await setup(t);
  for (const [productCode, count, first] of [
    ["01", 20, "Stocks"],
    ["21", 17, "Beneficiary certificates"],
    ["01", 19, null],
  ] as const) {
    const data = await readKis(
      { name: "kis_assets", args: {} },
      "UTC",
      { ...auth, product: productCode },
      dir,
      undefined,
      async (_url, init) =>
        init?.method === "POST"
          ? grant("valid-token")
          : Response.json({
              rt_cd: "0",
              output1: Array.from({ length: count }, () => ({ evlu_amt: "2" })),
              output2: { tot_asst_amt: "80" },
            }),
    );
    const result = parse(
      v.object({
        assetClassRows: v.array(
          v.object({ assetClass: v.optional(v.string()), value: v.number() }),
        ),
        layoutNotice: v.optional(v.string()),
      }),
      data,
      "assets",
    );
    assert.equal(result.assetClassRows.length, count);
    assert.equal(result.assetClassRows[0].assetClass, first ?? undefined);
    assert.equal(result.assetClassRows.at(-1)?.assetClass, first ? "Total" : undefined);
    assert.equal(Boolean(result.layoutNotice), !first);
  }
});

test("refreshed inquiries use the new bearer token and exclude unfilled orders", async (t) => {
  const dir = await setup(t);
  const methods: string[] = [];
  let issued = 0;
  const data = await readKis(
    { name: "kis_trades", args: { market: "overseas" } },
    "UTC",
    auth,
    dir,
    undefined,
    async (url, init) => {
      methods.push(init?.method ?? "");
      if (init?.method === "POST") return grant("grant-" + ++issued);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer grant-" + issued);
      const params = new URL(String(url)).searchParams;
      assert.equal(params.get("OVRS_EXCG_CD"), "%");
      assert.equal(params.get("CCLD_NCCS_DVSN"), "01");
      if (issued === 1) return Response.json({ rt_cd: "1", msg_cd: "EGW00123" });
      return Response.json({
        rt_cd: "0",
        output: [
          { pdno: "ABC", ft_ccld_qty: "0.5", ft_ccld_amt3: "10.50", tr_crcy_cd: "USD" },
          { pdno: "XYZ", ft_ccld_qty: "0" },
        ],
      });
    },
  );
  assert.deepEqual(methods, ["POST", "GET", "POST", "GET"]);
  assert.deepEqual(data, {
    more: false,
    trades: [{ productCode: "ABC", filledQuantity: 0.5, filledAmount: 10.5, currency: "USD" }],
  });
});

test("reads blank amounts as absent and names the field it cannot read", async (t) => {
  const dir = await setup(t);
  const run = (output1: unknown) =>
    readKis(holdings, "UTC", auth, dir, undefined, async (_url, init) =>
      init?.method === "POST" ? grant("valid-token") : Response.json({ ...balance, output1 }),
    );
  assert.deepEqual(await run([{ pdno: "000042", hldg_qty: " " }]), {
    positions: [{ productCode: "000042", quantity: null }],
    totals: [{ netAssets: -1.5 }],
    more: false,
  });
  await assert.rejects(run([{ pdno: "000042", hldg_qty: "many" }]), {
    message: "Invalid KIS inquiry data: TTTC8434R output1.hldg_qty",
  });
  await assert.rejects(run([{ pdno: 42 }]), {
    message: "Invalid KIS inquiry data: TTTC8434R output1.pdno",
  });
  await assert.rejects(run("none"), { message: "Invalid KIS inquiry data: TTTC8434R output1" });
});

test("a refused token grant reports the status and the brokerage's code, never its text", async (t) => {
  const dir = await setup(t);
  await assert.rejects(
    accessToken(dir, auth, async () =>
      Response.json({ error_code: "EGW00103", error_description: auth.appkey }, { status: 403 }),
    ),
    { message: "KIS token issuance failed (HTTP 403 EGW00103)" },
  );
  assert.equal(
    await accessToken(dir, auth, async () =>
      Response.json({ access_token: "text-lifetime", expires_in: "86400" }),
    ),
    "text-lifetime",
  );
});
