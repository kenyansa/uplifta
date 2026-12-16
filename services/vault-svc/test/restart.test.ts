// The local Vault keeps its keys when it is stopped (D25).
import { startVault } from "@uplifta/test-utils";
import { expect, it } from "vitest";
import { openVault, provisionVault, type VaultSecrets } from "../../../scripts/lib/vault.ts";
import { vaultKeys } from "../src/keys.ts";

it("opens what it wrapped before a restart, once it is unsealed again", async () => {
  const vault = await startVault();
  try {
    const kept: VaultSecrets[] = [];
    const secrets = await openVault(vault.url, undefined, (made) => kept.push(made));
    expect(kept).toEqual([secrets]);
    const token = await provisionVault(vault.url, secrets.rootToken);
    const key = Buffer.alloc(32, 7);
    const before = vaultKeys({ address: vault.url, token });
    const [[wrapped = ""], [hash]] = await Promise.all([before.wrap([key]), before.hash(["a"])]);

    await vault.restart();
    const after = vaultKeys({ address: vault.url, token });
    await expect(after.unwrap(wrapped)).rejects.toThrow("Vault answered 503");
    await expect(openVault(vault.url, undefined)).rejects.toThrow("infra:reset");
    const wrong = { ...secrets, unsealKey: Buffer.alloc(32).toString("base64") };
    await expect(openVault(vault.url, wrong)).rejects.toThrow("does not open");
    expect(await openVault(vault.url, secrets, (made) => kept.push(made))).toEqual(secrets);
    expect(kept).toHaveLength(1);
    expect(await provisionVault(vault.url, secrets.rootToken, token)).toBe(token);
    expect(await after.unwrap(wrapped)).toEqual(key);
    expect(await after.hash(["a"])).toEqual([hash]);
  } finally {
    await vault.stop();
  }
});
