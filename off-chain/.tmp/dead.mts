import { MeshWallet, YaciProvider } from "@meshsdk/core";
const words = "test test test test test test test test test test test test test test test test test test test test test test test sauce".split(" ");
async function probe(url: string) {
  const provider = new YaciProvider(url, "http://localhost:10000");
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
  await wallet.init();
  const addr = await wallet.getChangeAddress();
  try {
    const utxos = await provider.fetchAddressUTxOs(addr);
    console.log(url, "fetchAddressUTxOs ->", JSON.stringify(utxos).slice(0, 200));
  } catch (e: any) { console.log(url, "fetchAddressUTxOs THREW:", e?.message?.slice(0, 160)); }
  try {
    const assets = await provider.fetchAddressAssets(addr);
    console.log(url, "fetchAddressAssets ->", JSON.stringify(assets).slice(0, 200));
  } catch (e: any) { console.log(url, "fetchAddressAssets THREW:", e?.message?.slice(0, 160)); }
  try {
    const bal = await wallet.getBalance();
    console.log(url, "wallet.getBalance ->", JSON.stringify(bal).slice(0, 200));
  } catch (e: any) { console.log(url, "wallet.getBalance THREW:", e?.message?.slice(0, 160)); }
}
await probe("http://localhost:8081/api/v1/");
await probe("http://localhost:8080/api/v1/");
