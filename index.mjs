import { createProvider } from "./src/provider.mjs";

// Magpie treats every function exported by the entry module as a plugin.
export async function CozeHomePlugin() {
  return createProvider();
}
