import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { fail } from "./errors.mjs";

const schemaDirectory = new URL("../../schemas/", import.meta.url);
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);

function pathSegment(value) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value) ? `.${value}` : `[${JSON.stringify(value)}]`;
}

function schemaErrorPath(issue) {
  let path = "$";
  for (const rawSegment of (issue?.instancePath ?? "").split("/").slice(1)) {
    const segment = rawSegment.replaceAll("~1", "/").replaceAll("~0", "~");
    path += /^\d+$/.test(segment) ? `[${segment}]` : pathSegment(segment);
  }
  const property = issue?.params?.missingProperty ?? issue?.params?.additionalProperty;
  return property === undefined ? path : `${path}${pathSegment(property)}`;
}

// Compile only the schemas used by the command, once per process.
export function schemaCheck(name, errorCode) {
  let validate;
  return value => {
    validate ??= ajv.compile(JSON.parse(readFileSync(new URL(name + ".schema.json", schemaDirectory), "utf8")));
    if (validate(value)) return value;
    const issue = validate.errors[0];
    const path = schemaErrorPath(issue);
    const code = typeof errorCode === "function" ? errorCode(issue) : errorCode;
    fail(code, path + " " + issue.message, {
      path, details: { keyword: issue.keyword, schemaPath: issue.schemaPath }
    });
  };
}

export const validateDesignIntent = schemaCheck("design-intent", "E_DESIGN_INTENT_SCHEMA");
export const validateReviewReport = schemaCheck("review-report", "E_REVIEW_REPORT_SCHEMA");
export const validateProvenanceRecord = schemaCheck("provenance", "E_PROVENANCE_SCHEMA");
export const validateVisualScorecard = schemaCheck("visual-scorecard", "E_VISUAL_SCORECARD_SCHEMA");
export const validateVisualReview = schemaCheck("visual-review", "E_VISUAL_REVIEW_SCHEMA");

const reports = {
  designIntent: validateDesignIntent,
  reviewReport: validateReviewReport,
  provenance: validateProvenanceRecord,
  visualScorecard: validateVisualScorecard,
  visualReview: validateVisualReview
};

export function validateReportArtifact(kind, value) {
  if (!Object.hasOwn(reports, kind)) {
    fail("E_REPORT_KIND", "Unsupported report artifact " + (kind ?? "missing"), { path: "$.kind" });
  }
  return reports[kind](value);
}
