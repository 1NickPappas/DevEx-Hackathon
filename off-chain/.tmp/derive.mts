import { MeshWallet, YaciProvider } from "@meshsdk/core";
async function main() {
  const words = "test test test test test test test test test test test test test test test test test test test test test test test sauce".split(" ");
  console.log("words", words.length);
  const provider = new YaciProvider("http://localhost:8080/api/v1/", "http://localhost:10000");
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
  await wallet.init();
  console.log("ADDR", await wallet.getChangeAddress());
  console.log("UNUSED", await wallet.getUnusedAddresses());
  console.log("NET", await wallet.getNetworkId());
  console.log("BAL", JSON.stringify(await wallet.getBalance()));
}
main().catch((e) => { console.error("ERR", e?.message ?? e); process.exit(1); });
