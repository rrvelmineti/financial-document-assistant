import { x402Facilitator } from "@x402/core/facilitator";
import { ExactConcordiumScheme } from "@x402/concordium/exact/facilitator";
import { CONCORDIUM_TESTNET_CAIP2, getConcordiumGrpcUrl, parseGrpcUrl, toConcordiumFacilitatorSigner } from "@x402/concordium";
import { createFacilitatorApp, parseMaxAmounts } from "./app.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set.`);
  return value;
}

const network = (process.env.CCD_NETWORK?.trim() || CONCORDIUM_TESTNET_CAIP2) as `${string}:${string}`;
const address = required("CCD_FACILITATOR_ADDRESS");
const privateKey = required("CCD_FACILITATOR_PRIVATE_KEY");
const sellers = required("SELLER_ADDRESS").split(",").map((s) => s.trim()).filter(Boolean);
const token = process.env.FACILITATOR_TOKEN?.trim() || "";
const allowOpen = process.env.FACILITATOR_ALLOW_OPEN?.trim() === "1";
// The largest payment sponsored per asset, in its smallest unit: MAX_AMOUNTS="CCD=1000000,EURR=200000". CCD defaults
// to MAX_AMOUNT_MICROCCD (1 CCD); a PLT such as a stablecoin is sponsored only once it is listed here.
const maxAmount = parseMaxAmounts(process.env.MAX_AMOUNTS, process.env.MAX_AMOUNT_MICROCCD);
if (!token && allowOpen) console.warn("[facilitator] FACILITATOR_ALLOW_OPEN=1 and no FACILITATOR_TOKEN: /verify and /settle are open to anyone. Local tests only.");

const [host, port] = parseGrpcUrl(process.env.CCD_GRPC_URL?.trim() || getConcordiumGrpcUrl(network));
const signer = toConcordiumFacilitatorSigner(address, privateKey, { host, port, useTls: true });
const facilitator = new x402Facilitator().register(network, new ExactConcordiumScheme({ signer }));

const app = createFacilitatorApp({ facilitator, token, allowOpen, policy: { network, allowedPayTo: sellers, maxAmount } });
const listenPort = Number(process.env.PORT || 4022);
app.listen(listenPort, () => {
  console.log(`[facilitator] ${network} sponsor ${address} on :${listenPort}; sponsoring payments to ${sellers.join(", ")} in ${Object.keys(maxAmount).join(", ")}`);
});
