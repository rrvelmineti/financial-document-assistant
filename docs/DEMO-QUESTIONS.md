# Demo questions (strict mode)

Five questions that give the same result every time under the strict verifier (`quote-and-figure/2`, the default
`VERIFY_MODE=strict`). Four are verified and charged, and one is not in the documents and free. `npm run demo`
asks them in this order.

| # | Question | Expected verdict | Charged | Source |
| --- | --- | --- | --- | --- |
| 1 | What was the U.S. government's budget deficit for fiscal year 2025? | `answered` | 0.05 CCD | Treasury FY2025 Financial Report, p.9 |
| 2 | What were the U.S. government's gross costs in FY 2025? | `answered` | 0.05 CCD | Treasury FY2025 Financial Report, p.22 |
| 3 | What was the debt-to-GDP ratio at the end of FY 2025? | `answered` | 0.05 CCD | Treasury FY2025 Financial Report, p.33 |
| 4 | How many federal consolidation entities provided financial information for the FY 2025 Financial Report? | `answered` | 0.05 CCD | Treasury FY2025 Financial Report, p.19 |
| 5 | What was Apple's total revenue in fiscal year 2025? | `not_found` | free | not in the documents |

A full run costs the buyer 0.20 CCD. Fees are sponsored, so that is the only cost.

## How they were checked

On 6 December 2026, after the strict engine was deployed (release `06515165b01cf4422b415f89d058663a682f95b0`), each
question was asked three times in a row against the live gateway. Every run went through the real buyer
(`npm run ask`): registry lookup, badge check, x402 payment and audit-record check. Each question gave the same
verdict, the same billing outcome and **the same answer text** in all three runs. Every audit record re-hashed
correctly (`hash ✓`), and its verifier version was `quote-and-figure/2`.

### 1. Budget deficit FY2025: verified, 3 of 3

> For fiscal year 2025, the budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion.

Quote (p.9): "• The budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion and net operating cost
decreased by $292.0 billion (12.2 percent) to $2.1 trillion."

| Run | Audit id | Settlement |
| --- | --- | --- |
| 1 | `0fcf9375-f1a9-474e-8837-832709932cae` | [`2c980b1d…79cce0c10`](https://ccdexplorer.io/testnet/transaction/2c980b1d5f06eeae6dc94028d24844e46c445c9e95d76e59e6cc98679cce0c10) |
| 2 | `390858ce-bcf7-426f-86b6-e062e379047f` | [`54784e1e…0e88fd83f`](https://ccdexplorer.io/testnet/transaction/54784e1e3a87032cf4d53c47187094e5f790674a2429867c37252670e88fd83f) |
| 3 | `f1b16a9a-b5b0-48f7-a793-9cbc43468f2b` | [`95ed0e8c…c8f7ff552`](https://ccdexplorer.io/testnet/transaction/95ed0e8ce5bb1c58cdd65a5cc5c4470c223657032e00807104feb27c8f7ff552) |

### 2. Gross costs FY2025: verified, 3 of 3

> During FY 2025, the government's gross costs were $8.1 trillion.

Quote (p.22): "• The government's gross costs of $8.1 trillion, less $752.2 billion in revenues earned for goods and
services provided"

| Run | Audit id | Settlement |
| --- | --- | --- |
| 1 | `b529c869-7f56-4f6d-9d80-6f24d2b63bdf` | [`120a7ef1…c0361b751`](https://ccdexplorer.io/testnet/transaction/120a7ef14378d76426da0e4452225747ee1fe2b48287c6f19c96429c0361b751) |
| 2 | `d92802ad-994e-42ad-b141-363d81e40e9a` | [`26f564aa…eafcc8b2de`](https://ccdexplorer.io/testnet/transaction/26f564aaa58c6ff926935e0bf05833f1c1cb71a145f80e73e273384afcc8b2de) |
| 3 | `33248c78-15f1-4f66-9805-6c88fef77f9e` | [`1ff7802d…450ea3f8`](https://ccdexplorer.io/testnet/transaction/1ff7802d5aa409a29771cfb452e0d15fa33dcff2ba3399e3fb9e6cb0450ea3f8) |

### 3. Debt-to-GDP at the end of FY2025: verified, 3 of 3

> The debt-to-GDP ratio was 99 percent at the end of FY 2025.

Quote (p.33): "The debt was 99 percent of GDP at the end of FY 2025."

| Run | Audit id | Settlement |
| --- | --- | --- |
| 1 | `472c742d-66a7-4dc0-9b38-91ef87a764de` | [`b4020945…ca594d08`](https://ccdexplorer.io/testnet/transaction/b40209453431fde7c2ab6eacbeeed4bbdaea717b31ca98b5abc27081ca594d08) |
| 2 | `a6fc422d-7eb2-4827-b9c0-0d14db2a72ca` | [`b165ae47…5253a8d`](https://ccdexplorer.io/testnet/transaction/b165ae473e2d1ef276a130b1d9067cbbbc299e860c3952fcba274cfb55253a8d) |
| 3 | `4a522e8e-74cd-4467-b766-0e3d59d364c9` | [`eaa93d5a…05ca6029`](https://ccdexplorer.io/testnet/transaction/eaa93d5a851ffad0fa9439b3b31cd8a5cc5c9e8cc28545c8e60e00f505ca6029) |

### 4. Consolidation entities: verified, 3 of 3

> The Financial Report is prepared from financial information provided by 167 federal consolidation entities.

Quote (p.19): "The Financial Report is prepared from the financial information provided by 167 federal consolidation
entities (see"

| Run | Audit id | Settlement |
| --- | --- | --- |
| 1 | `8c933d88-69a0-4776-ab84-4228f076b54f` | [`2ec1c926…cb7cad774`](https://ccdexplorer.io/testnet/transaction/2ec1c926ecb0cb6011d7f0c2fa4954dc60db5462c2a6389fd74bb62cb7cad774) |
| 2 | `f76d0661-b1e7-4ae8-93a1-dbb12de887a5` | [`d78775a6…b3d31de9`](https://ccdexplorer.io/testnet/transaction/d78775a66674538b80dce38b141ced0ae9fb664dc03f7d8f3d1e15e2b3d31de9) |
| 3 | `654fc9f7-b6b6-4acf-86d9-7560e8c7902b` | [`d462e812…26cf12d9e`](https://ccdexplorer.io/testnet/transaction/d462e8125c7aab12200992ce95beeb8cb3fd12e5ad5ee138a614ea926cf12d9e) |

An earlier one-off probe of this question, before the three runs, was also verified but worded differently:
"A total of 167 federal consolidation entities provided financial information for the Financial Report." The verdict
and charge did not change.

### 5. Apple revenue: not found, free, 3 of 3

> Not found in these documents.

| Run | Audit id | Settlement |
| --- | --- | --- |
| 1 | `253ffd89-ac74-4640-b04c-562d3d59729e` | none (`not_charged`), balance unchanged |
| 2 | `9d538bf2-51b6-44fd-ac36-064ee4e1a38d` | none (`not_charged`), balance unchanged |
| 3 | `39e00a6c-316f-4644-a077-94316314616e` | none (`not_charged`), balance unchanged |

After all runs, `npm run audit:verify` reported: `30 records; chain intact; head matches
7d2b4aad6a9fc73ccaaf2288179d9b3749681de9be68520149d6f957ddc43bd1`, with 23 settled and 7 not charged.

## Not picked

- **"What was the Deposit Insurance Fund's net income for 2024?"** This was question 1 of the first demo
  (`docs/evidence/e2e-2026-12-06.md`). Under strict mode it is unstable. The model sometimes writes "December 31, 2024",
  but its quote is only the table row "Net Income (Loss) 15,259,556 (9,378,885)". The answer is then withheld with
  "The answer contains figures not in the cited quotes: 31." That happened in 2 of 3 runs, and those runs were free.
  It is a fair example of strict mode working, but a demo needs a predictable result.
- The SEC questions (total assets at September 30, 2025; VERA/VSIP participants and cost) were verified once each
  but were not run three times. Their answers repeat the date ("September 30"), which carries the same risk.

## If a result changes

The model runs at temperature 0, but Gemini does not guarantee identical output. If one of these questions is ever
withheld, the reason names the figure that was missing from the quotes, and the buyer pays nothing. Before recording,
re-run the check, one question at a time:

```bash
cd buyer && npm run ask -- "What was the debt-to-GDP ratio at the end of FY 2025?"
```
