// SPDX-License-Identifier: Apache-2.0

import Ajv from "ajv";
import addFormats from "ajv-formats";
import type { ValidationResult } from "../../core/types.ts";

import siteMapSchema from "../schemas/v1/SiteMap.json" with { type: "json" };
import flowRegistrySchema from "../schemas/v1/FlowRegistry.json" with { type: "json" };
import actionPolicySchema from "../schemas/v1/ActionPolicy.json" with { type: "json" };
import defectEntrySchema from "../schemas/v1/DefectEntry.json" with { type: "json" };
import replaySchema from "../schemas/v1/Replay.json" with { type: "json" };
import runSchema from "../schemas/v1/Run.json" with { type: "json" };

export type SchemaName = "SiteMap" | "FlowRegistry" | "ActionPolicy" | "DefectEntry" | "Replay" | "Run";

let ajv: Ajv | null = null;

function getAjv(): Ajv {
  if (ajv === null) {
    ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    ajv.addSchema(siteMapSchema, "SiteMap");
    ajv.addSchema(flowRegistrySchema, "FlowRegistry");
    ajv.addSchema(actionPolicySchema, "ActionPolicy");
    ajv.addSchema(defectEntrySchema, "DefectEntry");
    ajv.addSchema(replaySchema, "Replay");
    ajv.addSchema(runSchema, "Run");
  }
  return ajv;
}

export function validate(schemaName: SchemaName, data: unknown): ValidationResult {
  const validator = getAjv().getSchema(schemaName);
  if (!validator) {
    return { ok: false, errors: [`Unknown schema: ${schemaName}`] };
  }
  const ok = validator(data);
  if (ok) {
    return { ok: true, errors: [] };
  }
  const errs = (validator.errors ?? []).map(
    (e) => `${e.instancePath || "(root)"}: ${e.message ?? "validation failed"}`,
  );
  return { ok: false, errors: errs };
}
