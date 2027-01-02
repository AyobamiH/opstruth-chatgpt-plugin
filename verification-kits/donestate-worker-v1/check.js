import { createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { verifyRelease } from "./verify.js";

const [, , reportFile, targetFile, keyFile, mode] = process.argv;
if (!reportFile || !targetFile || !keyFile || (mode && mode !== "--historical")) {
  throw new Error("usage: node check.js report.json trusted-target.json trusted-public.pem [--historical]");
}
const read = async file => JSON.parse(await readFile(file, "utf8"));
const report = await read(reportFile);
const historical = mode === "--historical";
const decision = await verifyRelease(report, await read(targetFile), createPublicKey(await readFile(keyFile)),
  historical ? report.body.issuedAt : new Date().toISOString());
console.log(JSON.stringify({ historical, issuedAt: report.body.issuedAt, ...decision }, null, 2));
// Archive inspection must never authorise a current release.
if (historical || decision.verdict !== "SCOPED_PASS") process.exitCode = 2;
