# Testnet run: `npm run demo`, 7 December 2026

*Historical run under verifier quote-and-figure/2 (current: /4); free answers then still returned their text.*

One run of the buyer demo against the live gateway on Concordium testnet (`ccd:4221332d34e1694168c2a0c0b3fd0f27`),
made during a review of the submission. Strict verifier `quote-and-figure/2`. No private keys appear in this file.

- **Discovery:** `search_agents("verifiedanswers")` found 1 active agent, token 1843 (`JyP9UrFVDuoLXrDcfXPYK`).
- **Wake-up:** gateway 0.2 s, engine 0.3 s, facilitator 22.4 s (free plan, asleep).
- **Trust checks:** all 10 passed.
- **Buyer:** `4LUEAFFdb8ScPkF5A8nbnWuLrrqNDgx7YMYwH7wxWV7pDKEvD4`, starting balance 19,998.550000 CCD.

| # | Question | Verdict | Charged | Settlement | Balance after | Audit |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | What was the U.S. government's budget deficit for fiscal year 2025? | `answered` | 0.05 CCD | [`368ef91d…`](https://ccdexplorer.io/testnet/transaction/368ef91d02acf63ca971a795de3687df1170e46dc6f61abe946f3e1f66e88c90) | 19,998.500000 | [#39](https://verifiedanswers-gateway.onrender.com/audit/02e679c9-933b-4806-a71f-256cc40f4c38) hash ✓ |
| 2 | What were the U.S. government's gross costs in FY 2025? | `answered` | 0.05 CCD | [`ab6aa88c…`](https://ccdexplorer.io/testnet/transaction/ab6aa88c5af7b7d2beb485efac6864ae7681c05e3d01e099f9d4543247e9c2be) | 19,998.450000 | [#40](https://verifiedanswers-gateway.onrender.com/audit/d49bb696-3f79-4617-8afc-374060476848) hash ✓ |
| 3 | What was the debt-to-GDP ratio at the end of FY 2025? | `answered` | 0.05 CCD | [`0e20c0c4…`](https://ccdexplorer.io/testnet/transaction/0e20c0c4e80c6463b398e2cc7193acb3dbd6a7e180e63345fa51472089c4b4d9) | 19,998.400000 | [#41](https://verifiedanswers-gateway.onrender.com/audit/d890bd83-897d-4851-8dc9-4a6e258e64a7) hash ✓ |
| 4 | How many federal consolidation entities provided financial information for the FY 2025 Financial Report? | `answered` | 0.05 CCD | [`5786d6ca…`](https://ccdexplorer.io/testnet/transaction/5786d6cad7e37bba9d1174b9ed248ccf35037fc3e684fea9c0ec8fc8fa690c79) | 19,998.350000 | [#42](https://verifiedanswers-gateway.onrender.com/audit/158ae9ea-6c80-4c77-ae96-21eaefeda739) hash ✓ |
| 5 | What was Apple's total revenue in fiscal year 2025? | `not_found` | free | none: the signed transfer was never submitted | 19,998.350000 (unchanged) | [#43](https://verifiedanswers-gateway.onrender.com/audit/137c2efb-2268-417e-a194-f1ec15844660) hash ✓ |

**Total:** 0.20 CCD for four verified answers. Balance 19,998.550000 → 19,998.350000 CCD. Transactions 1 and 4 were
checked on CCDExplorer: "Success", sponsored, transferred.

Answers as printed:
1. "For fiscal year 2025, the budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion."
2. "During FY 2025, the government's gross costs were $8.1 trillion."
3. "The debt-to-GDP ratio was 99 percent at the end of FY 2025."
4. "A total of 167 federal consolidation entities provided financial information for the Financial Report."
   The verdict matches [DEMO-QUESTIONS.md](../DEMO-QUESTIONS.md). The wording differs slightly from the text recorded there.
5. "Not found in these documents."

## A withheld answer, for comparison

The demo has no withheld (`unverified`) case, because no question is reliably withheld. The audit log has two from
6 December: [#14](https://verifiedanswers-gateway.onrender.com/audit/87a37d3e-5a9a-4fb3-8d41-8bebc91c3ea4) and #15,
for "What was the Deposit Insurance Fund's net income for 2024?".
- The model answered, citing p.3 of the FDIC report ("Net Income (Loss) 15,259,556 (9,378,885)").
- The strict verifier withheld the answer: "The answer contains figures not in the cited quotes: 31". The answer said
  "December 31", and the quote does not contain it.
- Billing: "Answer withheld: its evidence did not check out. Withheld answers are free." Settlement `not_charged`,
  no transaction.

This shows the billing rule working: the model answered, the check failed, so the buyer paid nothing. It also shows a
known false positive in strict mode: the verifier is over-cautious about the day in a date.
