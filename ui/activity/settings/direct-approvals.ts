// Google may request a human response while an MCP call waits. Render the schema as controls,
// never instructions for the agent to accept, and send only values from an actual form submit.
import type { ActionEvent } from "../../kit/actions.ts";
import { h } from "../../kit/dom.ts";
import { button, copy, field, isRecord, list, text, value } from "./parts.ts";

type Scalar = string | number | boolean;
interface Choice { value: Scalar; label: string }
interface ApprovalField { name: string; label: string; description: string; type: "string" | "number" | "integer" | "boolean"; required: boolean; choices: Choice[] | null }
export interface DirectApproval { id: string; connectionId: string; message: string; fields: ApprovalField[] | null }
const scalar = (value: unknown): value is Scalar => typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value);

function readFields(schema: unknown): ApprovalField[] | null {
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return null;
  const properties = Object.entries(schema.properties);
  if (properties.length > 30) return null;
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some(name => typeof name !== "string" || !Object.hasOwn(schema.properties as object, name))) return null;
  const fields: ApprovalField[] = [];
  for (const [name, property] of properties) {
    if (!isRecord(property) || !name || name.length > 200) return null;
    const kind = property.type ?? (Array.isArray(property.enum) || Array.isArray(property.oneOf) ? "string" : undefined);
    if (!["string", "number", "integer", "boolean"].includes(String(kind))) return null;
    let choices: Choice[] | null = null;
    if (Array.isArray(property.enum)) {
      if (!property.enum.length || property.enum.length > 100 || !property.enum.every(scalar)) return null;
      choices = property.enum.map((entry, index) => ({ value: entry as Scalar, label: Array.isArray(property.enumNames) && typeof property.enumNames[index] === "string" ? property.enumNames[index] : String(entry) }));
    } else if (Array.isArray(property.oneOf)) {
      if (!property.oneOf.length || property.oneOf.length > 100 || !property.oneOf.every(item => isRecord(item) && scalar(item.const))) return null;
      choices = property.oneOf.map(item => ({ value: item.const as Scalar, label: text(item.title) || String(item.const) }));
    }
    fields.push({ name, label: text(property.title) || name, description: text(property.description), type: kind as ApprovalField["type"], required: required.includes(name), choices });
  }
  return fields;
}

export function readDirectApprovals(value: unknown): DirectApproval[] {
  return list<Record<string, unknown>>(value).filter(item => typeof item.id === "string" && Boolean(item.id) && typeof item.connectionId === "string")
    .map(item => ({ id: item.id as string, connectionId: item.connectionId as string, message: text(item.message), fields: readFields(item.requestedSchema) }));
}

export function approvalContent(approval: DirectApproval, action: ActionEvent): Record<string, Scalar> {
  if (!approval.fields) throw new Error("This approval form isn't supported. Cancel this request.");
  const content = Object.create(null) as Record<string, Scalar>;
  for (const property of approval.fields) {
    const raw = value(action, `approval:${property.name}`);
    if (property.choices) {
      if (!raw && !property.required) continue;
      const choice = property.choices.find((_, index) => String(index) === raw);
      if (!choice) throw new Error(`Choose ${property.label}.`);
      content[property.name] = choice.value;
    } else if (property.type === "boolean") content[property.name] = raw === "true";
    else if (!raw.trim() && !property.required) continue;
    else if (property.type === "number" || property.type === "integer") {
      const number = Number(raw);
      if (!raw.trim() || !Number.isFinite(number) || property.type === "integer" && !Number.isInteger(number)) throw new Error(`Enter a valid ${property.label}.`);
      content[property.name] = number;
    } else {
      if (property.required && !raw.trim()) throw new Error(`Enter ${property.label}.`);
      content[property.name] = raw;
    }
  }
  return content;
}

function control(property: ApprovalField, busy: boolean): HTMLElement {
  const name = `approval:${property.name}`;
  if (property.choices) return h("select", { class: "settings-input", attrs: { name, required: property.required, disabled: busy } },
    h("option", { attrs: { value: "" } }, "Choose an answer"), property.choices.map((choice, index) => h("option", { attrs: { value: String(index) } }, choice.label)));
  if (property.type === "boolean") return h("input", { attrs: { name, type: "checkbox", value: "true", disabled: busy } });
  return h("input", { class: "settings-input", attrs: { name, type: property.type === "string" ? "text" : "number", step: property.type === "integer" ? "1" : "any", required: property.required, disabled: busy } });
}

export function directApprovalView(approval: DirectApproval, busy: boolean): HTMLElement {
  return h("form", { class: "settings-form", attrs: { novalidate: true }, dataset: { action: "direct-approval-submit", id: approval.id, key: `direct-approval:${approval.id}` } },
    h("h3", null, "Google needs your response"), copy(approval.message),
    approval.fields ? approval.fields.map(property => field(property.label, control(property, busy), property.description)) : copy("This request uses an unsupported form. Cancel it to stop the pending action."),
    h("div", { class: "settings-form-actions" },
      button("Cancel Google request", "direct-approval-reply", { data: { id: approval.id, reply: "cancel" }, disabled: busy }),
      button("Decline Google request", "direct-approval-reply", { data: { id: approval.id, reply: "decline" }, disabled: busy }),
      approval.fields ? h("button", { class: "settings-button primary", attrs: { type: "submit", disabled: busy } }, "Submit response to Google") : null));
}
