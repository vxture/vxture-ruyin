/**
 * Separate publisher preparation from private-key-free package assembly.
 * @package @vxture/ruyin-release
 * @layer Infrastructure
 * @category security
 * @author AI-Generated
 * @date 2026-12-14
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// ============================================================================
// Exact input validation and existing host verification
// ============================================================================
const FORMAT = "ruyinpkg-registry-ed25519-v1";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fingerprint = (key) =>
  sha256(key.export({ type: "spki", format: "der" }));

function argumentsFor(options, fields) {
  if (
    !options ||
    Object.keys(options).some((key) => !fields.includes(key)) ||
    !fields.every(
      (key) => typeof options[key] === "string" && options[key].length,
    )
  ) {
    throw Error("Only the required inputs for this signing stage are accepted");
  }
  if (
    resolve(options.input) === resolve(options.output) ||
    existsSync(options.output)
  ) {
    throw Error(
      "Output must be a new file or directory; refusing to overwrite",
    );
  }
}

function readBounded(file, maximum) {
  const info = statSync(file);
  if (!info.isFile() || info.size > maximum)
    throw Error("Invalid signing input file");
  const bytes = readFileSync(file);
  if (bytes.length > maximum) throw Error("Invalid signing input file");
  return bytes;
}

function publisherPrivateKey(file) {
  try {
    const key = createPrivateKey(readBounded(file, 16384));
    if (key.asymmetricKeyType !== "ed25519") throw Error();
    return key;
  } catch {
    throw Error("Publisher key must be a readable Ed25519 private key file");
  }
}

function signatureBytes(value) {
  if (typeof value !== "string" || value.length !== 88)
    throw Error("Invalid publisher signature");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== value)
    throw Error("Invalid publisher signature");
  return bytes;
}

async function inspect(options) {
  const [
    { preflightPackage },
    { readPackage, CHECKSUMS_ENTRY, SIGNATURE_ENTRY },
    { parsePackageTrust },
    { writeZip },
  ] = await Promise.all([
    import("../../apps/local-host/dist/installer.js"),
    import("../../apps/local-host/dist/pkg.js"),
    import("../../apps/local-host/dist/package-signature.js"),
    import("../../packages/cli/dist/zip.js"),
  ]);
  const bytes = readBounded(options.input, 256 * 1024 * 1024),
    contents = readPackage(bytes);
  if (contents.has(SIGNATURE_ENTRY))
    throw Error(
      "Input is already signed; rebuild from source instead of replacing its signature",
    );
  const checked = preflightPackage(bytes, {
    runtimeVersion: options.runtimeVersion,
    requireSignature: false,
  });
  const publisher = checked.contract.product.publisher;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(publisher))
    throw Error("Invalid publisher identity");
  let trust;
  try {
    trust = parsePackageTrust(
      readBounded(options.trustFile, 1024 * 1024).toString("utf8"),
    );
  } catch {
    throw Error("Invalid public package trust file");
  }
  const author = trust.publisherKeys.get(publisher);
  if (!author) throw Error("Manifest publisher is not in public trust");
  if (fingerprint(author) === fingerprint(trust.registryKey))
    throw Error("Publisher and Registry keys must be distinct");
  const checksums = contents.get(CHECKSUMS_ENTRY);
  if (!checksums || checksums.length > 4 * 1024 * 1024)
    throw Error("Invalid CHECKSUMS size");
  const review = {
    schema: "ruyinpkg-signing-request/1",
    format: FORMAT,
    productId: checked.productId,
    version: checked.version,
    publisher,
    runtimeVersion: options.runtimeVersion,
    inputSha256: sha256(bytes),
    inputSize: bytes.length,
    checksumsSha256: sha256(checksums),
    publisherKeySha256: fingerprint(author),
    registryKeySha256: fingerprint(trust.registryKey),
  };
  return {
    contents,
    publisher,
    author,
    trust,
    checksums,
    review,
    SIGNATURE_ENTRY,
    preflightPackage,
    writeZip,
  };
}

// ============================================================================
// Publisher-only preparation; no Registry private key input exists
// ============================================================================
/**
 * Preflight unsigned bytes and sign their unchanged CHECKSUMS with the publisher key.
 * @param {object} options - Unsigned input, new output directory, publisher key, trust and runtime version.
 * @returns {Promise<object>} Exact input review and public key fingerprints.
 * @throws {Error} If preflight, trust, publisher key or exclusive output creation fail.
 */
export async function prepareAgentPackage(options) {
  argumentsFor(options, [
    "input",
    "output",
    "publisherKey",
    "trustFile",
    "runtimeVersion",
  ]);
  const inspected = await inspect(options),
    key = publisherPrivateKey(options.publisherKey);
  if (fingerprint(createPublicKey(key)) !== fingerprint(inspected.author)) {
    throw Error(
      "Publisher key does not match manifest publisher and public trust",
    );
  }
  const signature = sign(null, inspected.checksums, key).toString("base64");
  // Exclusive directory creation prevents replacing another review or input.
  // A review is complete only after all three files have been written.
  mkdirSync(options.output);
  writeFileSync(join(options.output, "CHECKSUMS"), inspected.checksums, {
    flag: "wx",
  });
  writeFileSync(join(options.output, "publisher.sig"), signature + "\n", {
    flag: "wx",
  });
  writeFileSync(
    join(options.output, "review.json"),
    JSON.stringify(inspected.review, null, 2) + "\n",
    { flag: "wx" },
  );
  return inspected.review;
}

// ============================================================================
// Assembly consumes the platform's existing SIGNATURE envelope and public trust
// ============================================================================
/**
 * Verify the reviewed input and both signatures before writing a new package.
 * @param {object} options - Unsigned input, prepared directory, envelope, trust, runtime version and new output.
 * @returns {Promise<object>} Verified identity and the signed archive's digest and size.
 * @throws {Error} If input/review changed, either signature fails, or output exists.
 */
export async function assembleAgentPackage(options) {
  argumentsFor(options, [
    "input",
    "output",
    "prepared",
    "signatureFile",
    "trustFile",
    "runtimeVersion",
  ]);
  const inspected = await inspect(options);
  const checksums = readBounded(
    join(options.prepared, "CHECKSUMS"),
    4 * 1024 * 1024,
  );
  if (!checksums.equals(inspected.checksums))
    throw Error("Prepared CHECKSUMS do not match input");
  const review = JSON.parse(
    readBounded(join(options.prepared, "review.json"), 16384).toString("utf8"),
  );
  if (
    !review ||
    Object.keys(review).length !== Object.keys(inspected.review).length ||
    Object.entries(inspected.review).some(
      ([key, value]) => review[key] !== value,
    )
  ) {
    throw Error(
      "Prepared review does not match input, runtime or public trust",
    );
  }
  const publisherSignature = readBounded(
    join(options.prepared, "publisher.sig"),
    128,
  )
    .toString("utf8")
    .trim();
  if (
    !verify(
      null,
      checksums,
      inspected.author,
      signatureBytes(publisherSignature),
    )
  ) {
    throw Error("Publisher verification failed");
  }
  const envelopeBytes = readBounded(options.signatureFile, 2048);
  const envelope = JSON.parse(envelopeBytes.toString("utf8"));
  if (
    !envelope ||
    envelope.version !== 1 ||
    envelope.publisher !== inspected.publisher ||
    envelope.publisherSignature !== publisherSignature
  ) {
    throw Error(
      "Registry envelope does not match the reviewed publisher signature",
    );
  }
  // Keep platform envelope bytes and all original package entries unchanged.
  inspected.contents.set(inspected.SIGNATURE_ENTRY, envelopeBytes);
  const signed = inspected.writeZip(
    [...inspected.contents].map(([name, data]) => ({ name, data })),
  );
  const checked = inspected.preflightPackage(signed, {
    runtimeVersion: options.runtimeVersion,
    requireSignature: true,
    trust: inspected.trust,
  });
  writeFileSync(options.output, signed, { flag: "wx" });
  return {
    productId: checked.productId,
    version: checked.version,
    publisher: inspected.publisher,
    signed: checked.signed,
    sha256: sha256(signed),
    size: signed.length,
  };
}

// ============================================================================
// CLI: the retired same-process dual-private-key command is rejected
// ============================================================================
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    const stage = process.argv[2];
    if (!["prepare", "assemble"].includes(stage))
      throw Error("Choose prepare or assemble");
    const fields =
      stage === "prepare"
        ? ["input", "output", "publisher-key", "trust", "runtime-version"]
        : [
            "input",
            "output",
            "prepared",
            "signature",
            "trust",
            "runtime-version",
          ];
    const { values } = parseArgs({
      args: process.argv.slice(3),
      options: Object.fromEntries(
        fields.map((name) => [name, { type: "string" }]),
      ),
    });
    const common = {
      input: values.input,
      output: values.output,
      trustFile: values.trust,
      runtimeVersion: values["runtime-version"],
    };
    const result =
      stage === "prepare"
        ? await prepareAgentPackage({
            ...common,
            publisherKey: values["publisher-key"],
          })
        : await assembleAgentPackage({
            ...common,
            prepared: values.prepared,
            signatureFile: values.signature,
          });
    console.log(JSON.stringify(result, null, 2));
  } catch {
    // Arguments and crypto failures may contain sensitive input; never echo them.
    console.error(
      "[sign-agent-package] failed: check stage, reviewed inputs, trust and new output path",
    );
    process.exitCode = 1;
  }
}
