# Demo questions (strict mode)

Five questions that gave the same result in every run under the strict verifier (`quote-and-figure/4`, the default
`VERIFY_MODE=strict`; checked three times each under `/3` and `/2`, once under `/4`). Four are verified and charged,
and one is not in the documents and free. `npm run demo` asks them in this order.

| # | Question | Expected verdict | Charged | Source |
| --- | --- | --- | --- | --- |
| 1 | What was the U.S. government's budget deficit for fiscal year 2025? | `answered` | 0.05 CCD | Treasury FY2025 Financial Report, p.9 |
| 2 | What were the U.S. government's gross costs in FY 2025? | `answered` | 0.05 CCD | Treasury FY2025 Financial Report, p.22 |
| 3 | What was the debt-to-GDP ratio at the end of FY 2025? | `answered` | 0.05 CCD | Treasury FY2025 Financial Report, p.33 |
| 4 | How many federal consolidation entities provided financial information for the FY 2025 Financial Report? | `answered` | 0.05 CCD | Treasury FY2025 Financial Report, p.19 |
| 5 | What was Apple's total revenue in fiscal year 2025? | `not_found` | free | not in the documents |

A full run costs the buyer 0.20 CCD. Fees are sponsored, so that is the only cost.

## Extra question on /try

The [`/try`](https://verifiedanswers-gateway.onrender.com/try) page shows the five questions above and this one as
buttons. `npm run demo` and `buyer/src/questions.ts` keep the five. It shows the verifier's date
rule (see [below](#deposit-insurance-fund-net-income-2024-verified-since-quote-and-figure3-3-of-3)).

| # | Question | Expected verdict | Charged | Source |
| --- | --- | --- | --- | --- |
| 6 | What was the Deposit Insurance Fund's net income for 2024? | `answered` | 0.05 CCD | FDIC 2024 financial section, p.3 |

## 9 December 2026, verifier quote-and-figure/4

After the Agent Card was re-pinned with verifier `quote-and-figure/4`, the six questions were asked once each on the
live gateway through [`/try`](https://verifiedanswers-gateway.onrender.com/try): the demo buyer, with its identity
proof attached, paying over x402 through the public `POST /ask`. Every result was as expected: five verified and
charged 0.05 CCD, and the Apple question not found and free. The free answer returned only its status, reason and
`citations_count`. Rows are in the order asked.

| Question | Audit | Verdict | Charged | Settlement |
| --- | --- | --- | --- | --- |
| 1. Budget deficit FY2025 | [#99](https://verifiedanswers-gateway.onrender.com/audit/b6fbe7c5-3f82-47b1-b06e-c457aef9d998) | `answered` | 0.05 CCD | [`08a0af4e…bf0c4343`](https://ccdexplorer.io/testnet/transaction/08a0af4eba0dd34b3d5a6e437de1437f76a15baac7c0845c73105fa7bf0c4343) |
| 2. Gross costs FY2025 | [#100](https://verifiedanswers-gateway.onrender.com/audit/b09e17ad-19e6-4636-9000-fdb8e7f177d6) | `answered` | 0.05 CCD | [`07a21a63…ac918ade`](https://ccdexplorer.io/testnet/transaction/07a21a63dd83ac94072d210a7d81d4256aa111f806f2929b318b653bac918ade) |
| 3. Debt-to-GDP FY2025 | [#101](https://verifiedanswers-gateway.onrender.com/audit/ca8d23b8-6f09-46f4-aa13-cb96a0a70053) | `answered` | 0.05 CCD | [`7ae246e1…1518c895`](https://ccdexplorer.io/testnet/transaction/7ae246e1e2f5c0a97005812b4eb1da766bbdf3b9006e9792222d4cf21518c895) |
| 5. Apple revenue | [#102](https://verifiedanswers-gateway.onrender.com/audit/efa48db2-fec1-4958-b7ad-db96d3b6500c) | `not_found` | free | none (`not_charged`), the signed transfer was never submitted |
| 6. Deposit Insurance Fund net income 2024 | [#103](https://verifiedanswers-gateway.onrender.com/audit/2e6ba35f-ccd3-46c3-bf89-2a18b1eb2641) | `answered` | 0.05 CCD | [`fef21350…b4037ca5`](https://ccdexplorer.io/testnet/transaction/fef21350e8ae40c9dd2482f418664fddfca8db3680a1d537ec510532b4037ca5) |
| 4. Consolidation entities | [#104](https://verifiedanswers-gateway.onrender.com/audit/bf2a49cb-c76b-48f4-b436-330572ce5937) | `answered` | 0.05 CCD | [`8fb931d1…f790e820`](https://ccdexplorer.io/testnet/transaction/8fb931d19734780dc5eaefd455d9a027660240b6ab6893f58784d160f790e820) |

The sections below are earlier runs, under `quote-and-figure/3` and `/2`.

## How they were checked (earlier run, 7 December 2026, `quote-and-figure/3`)

On 7 December 2026, after verifier `quote-and-figure/3` was deployed (engine release
`876b4fa2045ec7010c270aa800bff97222060f22`), `npm run demo` ran three times against the live gateway, through the
real buyer: registry lookup, badge check, x402 payment and audit-record check. Twice Gemini answered HTTP 503; those
two questions came back `error` and free, and each was asked once more with `npm run ask`. Each question then gave
the same verdict and billing outcome in all three runs. Every audit record re-hashed correctly (`hash ✓`, `commitment
✓`) and names verifier `quote-and-figure/3`. The answer text was identical in all three runs for questions 1, 3 and 5;
for 2 and 4 the wording varied (shown below) but every figure and the verdict were the same.

### 1. Budget deficit FY2025: verified, 3 of 3

> For fiscal year 2025, the budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion.

Quote (p.9): "• The budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion and net operating cost"

| Run | Audit | Verdict | Settlement |
| --- | --- | --- | --- |
| (retried) | [#47](https://verifiedanswers-gateway.onrender.com/audit/46c7d051-949d-41d0-aac7-4563e0bd730b) | `error`: Gemini HTTP 503 | none (`not_charged`), balance unchanged |
| 1 | [#52](https://verifiedanswers-gateway.onrender.com/audit/3e8ec68b-0888-4308-a155-84ef27b1c87f) | `answered` | [`2a053f2f…e2be8c0a`](https://ccdexplorer.io/testnet/transaction/2a053f2f607a06e888a2ac7395533e1b274128518be0128cc135801be2be8c0a) |
| 2 | [#57](https://verifiedanswers-gateway.onrender.com/audit/8e3e521e-4ff5-4c56-a336-ba3de9335546) | `answered` | [`8a66a328…86936c8a`](https://ccdexplorer.io/testnet/transaction/8a66a328fa14f45da74f89a65103e3b10a7a303d1d7ffccb8678b93b86936c8a) |
| 3 | [#65](https://verifiedanswers-gateway.onrender.com/audit/f4cb3ef1-16cd-4b57-9fbc-d2e72fac02c4) | `answered` | [`14d7113b…4755931c`](https://ccdexplorer.io/testnet/transaction/14d7113bdd42aabb9832d61ac109acac45495eae938aa35d39d8a30d4755931c) |

### 2. Gross costs FY2025: verified, 3 of 3

> During FY 2025, the government's gross costs were $8.1 trillion.

> The government's gross costs were $8.1 trillion in FY 2025.

Quote (p.22): "• The government's gross costs of $8.1 trillion, less $752.2 billion in revenues earned for goods and
services provided"

| Run | Audit | Verdict | Settlement |
| --- | --- | --- | --- |
| 1 | [#48](https://verifiedanswers-gateway.onrender.com/audit/76c7ef8e-7248-491c-8438-8e00cde6caff) | `answered` | [`82eeb738…1607515f`](https://ccdexplorer.io/testnet/transaction/82eeb738407505c4bac2f7be2c510283d6c27e73f9952f30e705a1311607515f) |
| 2 | [#53](https://verifiedanswers-gateway.onrender.com/audit/0631ac3e-1688-4337-870f-688710d94e45) | `answered` | [`5753af58…7e4dfd57`](https://ccdexplorer.io/testnet/transaction/5753af588c4b549915c479f6dc5808d4b933dd0178115aed55e59ff77e4dfd57) |
| 3 | [#58](https://verifiedanswers-gateway.onrender.com/audit/6f5f0272-a75f-42e4-9fbc-8fc576637f69) | `answered` | [`8809aa14…b29b35ca`](https://ccdexplorer.io/testnet/transaction/8809aa141d7e48e214a763156fca014295342b4246581c0c01a294dfb29b35ca) |

### 3. Debt-to-GDP at the end of FY2025: verified, 3 of 3

> The debt-to-GDP ratio was 99 percent at the end of FY 2025.

Quote (p.33): "The debt was 99 percent of GDP at the end of FY 2025."

| Run | Audit | Verdict | Settlement |
| --- | --- | --- | --- |
| 1 | [#49](https://verifiedanswers-gateway.onrender.com/audit/c0507507-6039-4028-bf0a-dbcaf3b7eb74) | `answered` | [`df92a2d7…cef42805`](https://ccdexplorer.io/testnet/transaction/df92a2d7c20492898bb3dfa7beb16b63d99db680d7bcbd7bb3803853cef42805) |
| 2 | [#54](https://verifiedanswers-gateway.onrender.com/audit/56d936f4-0a1f-4a53-9595-f65f11b279b1) | `answered` | [`63e6d222…eef911c2`](https://ccdexplorer.io/testnet/transaction/63e6d22241b7580d5a3db8d4a9d2f2cbb8caebfc3882f59db010c560eef911c2) |
| (retried) | [#59](https://verifiedanswers-gateway.onrender.com/audit/d16e8733-a57d-4cf3-8044-55a3d8d54c5c) | `error`: Gemini HTTP 503 | none (`not_charged`), balance unchanged |
| 3 | [#66](https://verifiedanswers-gateway.onrender.com/audit/69fb1772-97d5-4e10-9e35-bc7e2b0b7dee) | `answered` | [`9ac4fc61…0c16f783`](https://ccdexplorer.io/testnet/transaction/9ac4fc610697a34256b4c040b3feaaa486177ea3ee2eb871fb552c920c16f783) |

### 4. Consolidation entities: verified, 3 of 3

> The Financial Report is prepared from the financial information provided by 167 federal consolidation entities, and there are a total of 167 entities that meet the consolidation criteria.

> A total of 167 federal consolidation entities provided financial information for the Financial Report.

> The Financial Report is prepared from financial information provided by 167 federal consolidation entities.

Quote (p.19): "The Financial Report is prepared from the financial information provided by 167 federal consolidation
entities (see". Run 1 also cited p.205: "There are a total of 167 entities that meet the consolidation criteria, and as
such are included in the Financial Report."

| Run | Audit | Verdict | Settlement |
| --- | --- | --- | --- |
| 1 | [#50](https://verifiedanswers-gateway.onrender.com/audit/edba0156-6029-4641-b64c-c5292949a269) | `answered` | [`26c97ba8…fc812c3f`](https://ccdexplorer.io/testnet/transaction/26c97ba852d425a178325d7b94656ca4c50386321f15ea40bf2a72ecfc812c3f) |
| 2 | [#55](https://verifiedanswers-gateway.onrender.com/audit/0dfbf2be-d670-4313-b1b0-5c7f6fd355f0) | `answered` | [`44b3def2…f10c057c`](https://ccdexplorer.io/testnet/transaction/44b3def232370709a72bf6b58f4e8cf90aef75fd57ca21a97b4a2ae5f10c057c) |
| 3 | [#60](https://verifiedanswers-gateway.onrender.com/audit/86e57e3b-d907-4dce-adc3-6d9ced3ba6b5) | `answered` | [`7df3ba0c…9f03e94e`](https://ccdexplorer.io/testnet/transaction/7df3ba0c5a50c52d0eafcf5759608e0a86d6c408056dd1319659d34f9f03e94e) |

### 5. Apple revenue: not found, free, 3 of 3

> Not found in these documents.

| Run | Audit | Verdict | Settlement |
| --- | --- | --- | --- |
| 1 | [#51](https://verifiedanswers-gateway.onrender.com/audit/fda63d65-d9ca-417c-a11c-0c9fb56ec98b) | `not_found` | none (`not_charged`), balance unchanged |
| 2 | [#56](https://verifiedanswers-gateway.onrender.com/audit/eebc6a2a-bde7-4965-8d52-b0dbbec5b115) | `not_found` | none (`not_charged`), balance unchanged |
| 3 | [#61](https://verifiedanswers-gateway.onrender.com/audit/d325a444-38ec-4df3-8d89-9b2d845d88ed) | `not_found` | none (`not_charged`), balance unchanged |

After all runs (and the Deposit Insurance Fund runs below), `npm run audit:verify` reported: `66 records, checked
publicly; chain intact; head matches beeeafce2d8a98159ec175508a7d5cb29c2e95d853e41ad0273cf03c6194f3d8`, with 49 settled
and 17 not charged, and the on-chain anchor of record #45 matching the chain.

The previous check, on 6 December under `quote-and-figure/2` (release `1bf93237`), gave the same verdicts 3 of 3; its
audit ids are in the git history of this file.

## Deposit Insurance Fund net income, 2024: verified since `quote-and-figure/3`, 3 of 3

"What was the Deposit Insurance Fund's net income for 2024?" was question 1 of the first demo
(`docs/evidence/e2e-2026-12-06.md`). Under `quote-and-figure/2` it was unstable: the model writes "December 31,
2024", but its quote is only the table row, so the answer was withheld in 2 of 3 runs with "The answer contains
figures not in the cited quotes: 31" (for example [audit #14](https://verifiedanswers-gateway.onrender.com/audit/87a37d3e-5a9a-4fb3-8d41-8bebc91c3ea4)).
That was a false positive: the page header says "For the Years Ended December 31". Since `/3`, the day of a date is
allowed when that month and day are written on a cited page; every other figure still needs a quote, and an invented
day is still withheld (see [ARCHITECTURE.md](ARCHITECTURE.md), verifier rule 7).

Asked three times on 7 December with `npm run ask`:

> For the year ended December 31, 2024, the Deposit Insurance Fund reported a Net Income of $ 15,259,556 thousand.

> For the year ended December 31, 2024, the Deposit Insurance Fund reported a net income of $ 15,259,556 thousand.

Quote (FDIC 2024 financial section, p.3): "Net Income (Loss) 15,259,556 (9,378,885)"; runs 2 and 3 also cited
"(Dollars in Thousands)". The "31" is in neither quote; it is in the page header. "2024" comes from the page's year
columns and the question.

| Run | Audit | Verdict | Settlement |
| --- | --- | --- | --- |
| 1 | [#62](https://verifiedanswers-gateway.onrender.com/audit/fc4eee38-58c0-40fd-86a9-b3d5656a63bf) | `answered` | [`210b4025…56a4960e`](https://ccdexplorer.io/testnet/transaction/210b40256fd1851eab1e3bc506df1486479588be8534f0058526248a56a4960e) |
| 2 | [#63](https://verifiedanswers-gateway.onrender.com/audit/3a027aef-d761-4d6a-9d69-35fb721d8b90) | `answered` | [`52879b37…e726bd69`](https://ccdexplorer.io/testnet/transaction/52879b37f33a7c47bbf1533e5ce4e5fc2741f020ea07ce6b420d8c18e726bd69) |
| 3 | [#64](https://verifiedanswers-gateway.onrender.com/audit/5ea44016-ae8d-4b5a-a65f-30a9df761b45) | `answered` | [`773b986c…3b3777a0`](https://ccdexplorer.io/testnet/transaction/773b986c66bd723f7452c87da217f4d99dc8043b49e1ca3b52849f6e3b3777a0) |

Under `quote-and-figure/4` it was verified and charged again on 9 December
([audit #103](https://verifiedanswers-gateway.onrender.com/audit/2e6ba35f-ccd3-46c3-bf89-2a18b1eb2641), see above).

It stays out of the five demo questions so the demo list (and `buyer/src/questions.ts`) does not change before
recording. It is the sixth button on `/try`, to show the date rule.

## Not picked

- The SEC questions (total assets at September 30, 2025; VERA/VSIP participants and cost) were verified once each
  under `/2` but were not run three times. Their answers repeat the date ("September 30"); under `/3` that date is
  allowed when the cited page writes it, but they have not been re-run.

## If a result changes

The model runs at temperature 0, but Gemini does not guarantee identical output. If one of these questions is ever
withheld, the reason names the figure that was missing from the quotes, and the buyer pays nothing. Before recording,
re-run the check, one question at a time:

```bash
cd buyer && npm run ask -- "What was the debt-to-GDP ratio at the end of FY 2025?"
```
