/**
 * Exercise the separate release stages against the real built host verifier.
 * @package @vxture/ruyin-release
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-14
 */
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash, sign, verify } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as signer from "./sign-agent-package.mjs";

// ============================================================================
// Both exported APIs and the CLI reject the retired dual-private-key path
// ============================================================================
test("signing stages reject extra key inputs and the old CLI without echoing arguments", async () => {
  assert.equal("signAgentPackage" in signer, false);
  await assert.rejects(
    signer.prepareAgentPackage({ registryKey: "not-read" }),
    /required inputs/,
  );
  await assert.rejects(
    signer.assembleAgentPackage({ publisherKey: "not-read" }),
    /required inputs/,
  );
  const script = fileURLToPath(
    new URL("./sign-agent-package.mjs", import.meta.url),
  );
  for (const args of [
    ["--registry-key", "PRIVATE_SENTINEL"],
    ["prepare", "--registry-key", "PRIVATE_SENTINEL"],
    ["assemble", "--publisher-key", "PRIVATE_SENTINEL"],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /check stage/);
    assert.doesNotMatch(result.stderr, /PRIVATE_SENTINEL/);
  }
});

// ============================================================================
// Built-runtime regression; temporary fixture keys never provision real trust
// ============================================================================
test("publisher preparation and key-free assembly preserve the platform v1 envelope and host checks", async (t) => {
  if (
    !existsSync(
      new URL("../../apps/local-host/dist/installer.js", import.meta.url),
    )
  ) {
    assert.notEqual(
      process.env.RUYIN_REQUIRE_BUILT_TESTS,
      "1",
      "Build before required signing integration",
    );
    return t.skip("Requires built runtime; mandatory in CI build job");
  }
  const [
    { packProduct },
    { writeZip },
    { readPackage },
    { preflightPackage },
    { parsePackageTrust, countersignaturePayload },
  ] = await Promise.all([
    import("../../packages/cli/dist/pack.js"),
    import("../../packages/cli/dist/zip.js"),
    import("../../apps/local-host/dist/pkg.js"),
    import("../../apps/local-host/dist/installer.js"),
    import("../../apps/local-host/dist/package-signature.js"),
  ]);
  const root = mkdtempSync(join(tmpdir(), "ruyin-signer-"));
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const publicPem = (key) => key.export({ type: "spki", format: "pem" });
  const privatePem = (key) => key.export({ type: "pkcs8", format: "pem" });
  try {
    const author = generateKeyPairSync("ed25519"),
      registry = generateKeyPairSync("ed25519"),
      other = generateKeyPairSync("ed25519");
    const trustText = JSON.stringify({
      version: 1,
      registryKey: publicPem(registry.publicKey),
      publisherKeys: { vxture: publicPem(author.publicKey) },
    });
    const common = {
      input: join(root, "input.ruyinpkg"),
      trustFile: join(root, "trust.json"),
      runtimeVersion: "0.2.1-beta.1",
    };
    const prep = {
      ...common,
      output: join(root, "prepared"),
      publisherKey: join(root, "publisher.pem"),
    };
    const assembly = {
      ...common,
      output: join(root, "signed.ruyinpkg"),
      prepared: prep.output,
      signatureFile: join(root, "SIGNATURE"),
    };
    const refused = { ...assembly, output: join(root, "never.ruyinpkg") };
    const original = packProduct(resolve("products/bidproposal")).buffer;
    writeFileSync(common.input, original);
    writeFileSync(common.trustFile, trustText);
    writeFileSync(prep.publisherKey, privatePem(author.privateKey));

    await t.test(
      "prepare refuses wrong publisher key and invalid private input before creating output",
      async () => {
        writeFileSync(prep.publisherKey, privatePem(other.privateKey));
        await assert.rejects(
          signer.prepareAgentPackage(prep),
          /Publisher key does not match/,
        );
        writeFileSync(prep.publisherKey, "PRIVATE_SENTINEL_DO_NOT_LOG");
        await assert.rejects(
          signer.prepareAgentPackage(prep),
          (error) =>
            /readable Ed25519/.test(error.message) &&
            !/SENTINEL/.test(error.message),
        );
        assert.equal(existsSync(prep.output), false);
        writeFileSync(prep.publisherKey, privatePem(author.privateKey));
      },
    );

    const review = await signer.prepareAgentPackage(prep);
    const checksums = readFileSync(join(prep.output, "CHECKSUMS"));
    const publisherSignature = readFileSync(
      join(prep.output, "publisher.sig"),
      "utf8",
    ).trim();
    await t.test(
      "prepare emits only unchanged checksums, publisher signature and review",
      async () => {
        assert.deepEqual(readdirSync(prep.output).sort(), [
          "CHECKSUMS",
          "publisher.sig",
          "review.json",
        ]);
        assert.deepEqual(checksums, readPackage(original).get("CHECKSUMS"));
        assert.equal(review.inputSha256, hash(original));
        assert.equal(review.checksumsSha256, hash(checksums));
        assert.equal(
          verify(
            null,
            checksums,
            author.publicKey,
            Buffer.from(publisherSignature, "base64"),
          ),
          true,
        );
        await assert.rejects(
          signer.prepareAgentPackage(prep),
          /new file or directory/,
        );
        await assert.rejects(
          signer.prepareAgentPackage({ ...prep, output: common.input }),
          /new file or directory/,
        );
        assert.deepEqual(readFileSync(common.input), original);
      },
    );

    // This reproduces the platform countersigner's existing wire format, without
    // importing another repository or adding a production signing implementation.
    const payload = Buffer.from(
      JSON.stringify([
        "ruyinpkg-registry-ed25519-v1",
        "vxture",
        hash(checksums),
        publisherSignature,
      ]),
    );
    assert.deepEqual(
      countersignaturePayload("vxture", checksums, publisherSignature),
      payload,
    );
    const envelope = {
      version: 1,
      publisher: "vxture",
      publisherSignature,
      registrySignature: sign(null, payload, registry.privateKey).toString(
        "base64",
      ),
    };
    const envelopeBytes = Buffer.from(JSON.stringify(envelope) + "\n");
    writeFileSync(assembly.signatureFile, envelopeBytes);
    rmSync(prep.publisherKey);
    const result = await signer.assembleAgentPackage(assembly),
      signed = readFileSync(assembly.output);
    await t.test(
      "assembly succeeds with no private key files and preserves every original entry",
      async () => {
        assert.equal(existsSync(prep.publisherKey), false);
        assert.equal(existsSync(join(root, "registry.pem")), false);
        assert.equal(result.signed, true);
        assert.equal(result.sha256, hash(signed));
        assert.equal(result.size, signed.length);
        assert.equal(
          preflightPackage(signed, {
            runtimeVersion: common.runtimeVersion,
            requireSignature: true,
            trust: parsePackageTrust(trustText),
          }).signed,
          true,
        );
        const entries = readPackage(signed);
        for (const [name, data] of readPackage(original))
          assert.deepEqual(entries.get(name), data);
        assert.deepEqual(entries.get("SIGNATURE"), envelopeBytes);
        assert.deepEqual(readFileSync(common.input), original);
        await assert.rejects(
          signer.assembleAgentPackage(assembly),
          /new file or directory/,
        );
        assert.deepEqual(readFileSync(assembly.output), signed);
        await assert.rejects(
          signer.assembleAgentPackage({ ...refused, input: assembly.output }),
          /already signed/,
        );
        await assert.rejects(
          signer.prepareAgentPackage({
            ...prep,
            input: assembly.output,
            output: join(root, "signed-refused"),
          }),
          /already signed/,
        );
      },
    );

    await t.test(
      "assembly refuses a different archive even when its original entries and checksums are valid",
      async () => {
        const reordered = writeZip(
          [...readPackage(original)]
            .reverse()
            .map(([name, data]) => ({ name, data })),
        );
        assert.notEqual(hash(reordered), hash(original));
        writeFileSync(common.input, reordered);
        try {
          await assert.rejects(
            signer.assembleAgentPackage(refused),
            /Prepared review/,
          );
        } finally {
          writeFileSync(common.input, original);
        }
        assert.equal(existsSync(refused.output), false);
      },
    );

    await t.test(
      "malformed and oversized platform envelopes cannot create output",
      async () => {
        for (const bytes of [Buffer.from("{invalid"), Buffer.alloc(2049)]) {
          writeFileSync(assembly.signatureFile, bytes);
          try {
            await assert.rejects(signer.assembleAgentPackage(refused));
          } finally {
            writeFileSync(assembly.signatureFile, envelopeBytes);
          }
          assert.equal(existsSync(refused.output), false);
        }
      },
    );

    for (const [label, patch] of [
      ["wrong publisher", { publisher: "someone-else" }],
      ["wrong envelope version", { version: 2 }],
      [
        "wrong publisher signature",
        {
          publisherSignature: sign(null, checksums, other.privateKey).toString(
            "base64",
          ),
        },
      ],
      [
        "wrong Registry signature",
        {
          registrySignature: sign(null, payload, other.privateKey).toString(
            "base64",
          ),
        },
      ],
      ["malformed Registry signature", { registrySignature: "invalid" }],
    ]) {
      await t.test(`assembly refuses ${label} without output`, async () => {
        writeFileSync(
          assembly.signatureFile,
          JSON.stringify({ ...envelope, ...patch }),
        );
        try {
          await assert.rejects(signer.assembleAgentPackage(refused));
        } finally {
          writeFileSync(assembly.signatureFile, envelopeBytes);
        }
        assert.equal(existsSync(refused.output), false);
      });
    }
    for (const [name, changed] of [
      ["CHECKSUMS", Buffer.from("changed")],
      ["publisher.sig", Buffer.from("not-base64")],
      [
        "review.json",
        Buffer.from(JSON.stringify({ ...review, inputSha256: "0".repeat(64) })),
      ],
    ]) {
      await t.test(`assembly refuses changed ${name}`, async () => {
        const file = join(prep.output, name),
          previous = readFileSync(file);
        writeFileSync(file, changed);
        try {
          await assert.rejects(signer.assembleAgentPackage(refused));
        } finally {
          writeFileSync(file, previous);
        }
        assert.equal(existsSync(refused.output), false);
      });
    }
    await t.test(
      "assembly binds the public trust, publisher and runtime to the reviewed input",
      async () => {
        const wrong = JSON.parse(trustText);
        for (const change of [
          { ...wrong, registryKey: publicPem(other.publicKey) },
          { ...wrong, publisherKeys: { vxture: publicPem(other.publicKey) } },
          { ...wrong, publisherKeys: {} },
          { ...wrong, registryKey: publicPem(author.publicKey) },
        ]) {
          writeFileSync(common.trustFile, JSON.stringify(change));
          try {
            await assert.rejects(signer.assembleAgentPackage(refused));
          } finally {
            writeFileSync(common.trustFile, trustText);
          }
        }
        await assert.rejects(
          signer.assembleAgentPackage({ ...refused, runtimeVersion: "99.0.0" }),
          /Prepared review/,
        );
      },
    );

    // Both stages retain the real host's integrity, compatibility and payload gates.
    await t.test(
      "both stages reject tampered bytes and native payloads before writing output",
      async () => {
        writeFileSync(prep.publisherKey, privatePem(author.privateKey));
        const nextPrep = { ...prep, output: join(root, "never-prepared") };
        const tampered = readPackage(original);
        tampered.set("ruyin.product.yaml", Buffer.from("tampered"));
        const native = readPackage(original);
        native.set("payload.exe", Buffer.from("MZ"));
        native.set(
          "CHECKSUMS",
          Buffer.from(
            [...native]
              .filter(([name]) => name !== "CHECKSUMS")
              .map(([name, data]) => `${hash(data)}  ${name}`)
              .join("\n") + "\n",
          ),
        );
        for (const [entries, code] of [
          [tampered, "INTEGRITY_FAILED"],
          [native, "INVALID_AGENT_PAYLOAD"],
        ]) {
          writeFileSync(
            common.input,
            writeZip([...entries].map(([name, data]) => ({ name, data }))),
          );
          await assert.rejects(signer.prepareAgentPackage(nextPrep), { code });
          await assert.rejects(signer.assembleAgentPackage(refused), { code });
        }
        writeFileSync(common.input, original);
        await assert.rejects(
          signer.prepareAgentPackage({ ...nextPrep, runtimeVersion: "0.0.0" }),
          { code: "RUNTIME_INCOMPATIBLE" },
        );
        assert.equal(existsSync(nextPrep.output), false);
        assert.equal(existsSync(refused.output), false);
      },
    );
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    rmSync(root, { recursive: true, force: true });
  }
});
