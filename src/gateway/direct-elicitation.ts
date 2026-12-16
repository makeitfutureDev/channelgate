// External provider approvals are answered only by the connection owner's authenticated browser.
// Auto, admin bypass and another administrator's rank never provide an answer here.
import { randomUUID } from "node:crypto";
import { DirectConnectionError } from "./direct-connections.ts";

export type FormAnswer = { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean> };
export interface ExternalForm { message: string; requestedSchema: Record<string, unknown> }
interface Pending { id: string; ownerId: string; connectionId: string; form: ExternalForm; settle(answer: FormAnswer): void }
const pending = new Map<string, Pending>();
const scalar = (value: unknown) => ["string", "number", "boolean"].includes(typeof value) && (typeof value !== "number" || Number.isFinite(value));
function fieldValid(field: Record<string, unknown>, value: unknown): boolean {
  if (!scalar(value)) return false;
  if (Array.isArray(field.enum) && !field.enum.includes(value)) return false;
  if (Array.isArray(field.oneOf) && !field.oneOf.some(item => item && typeof item === "object" && (item as Record<string, unknown>).const === value)) return false;
  if (field.type === "integer" && (typeof value !== "number" || !Number.isInteger(value))) return false;
  if (field.type && field.type !== "integer" && typeof value !== field.type) return false;
  if (typeof value === "string" && (value.length > 4096 || (typeof field.minLength === "number" && value.length < field.minLength)
    || (typeof field.maxLength === "number" && value.length > field.maxLength))) return false;
  if (typeof value === "number" && ((typeof field.minimum === "number" && value < field.minimum) || (typeof field.maximum === "number" && value > field.maximum))) return false;
  return true;
}
function supportedSchema(schema: Record<string, unknown>): boolean {
  if (Object.keys(schema).some(key => !["type", "properties", "required", "title", "description", "additionalProperties", "$schema"].includes(key))) return false;
  if (schema.type !== "object" || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) return false;
  const fields = Object.values(schema.properties);
  return fields.length <= 20 && fields.every(field => {
    if (!field || typeof field !== "object" || Array.isArray(field)) return false;
    const v = field as Record<string, unknown>;
    const keys = ["type", "title", "description", "enum", "enumNames", "oneOf", "default", "minLength", "maxLength", "minimum", "maximum"];
    return Object.keys(v).every(key => keys.includes(key)) && (!v.type || ["string", "number", "integer", "boolean"].includes(String(v.type)))
      && (!v.enum || Array.isArray(v.enum) && v.enum.length <= 50 && v.enum.every(scalar))
      && (!v.oneOf || Array.isArray(v.oneOf) && v.oneOf.length <= 50 && v.oneOf.every(item => item && typeof item === "object" && scalar((item as Record<string, unknown>).const)));
  });
}
export function listDirectApprovals(ownerId: string) {
  return [...pending.values()].filter(item => item.ownerId === ownerId).map(item => ({ id: item.id, connectionId: item.connectionId, ...item.form }));
}
export function answerDirectApproval(ownerId: string, id: string, input: unknown): void {
  const item = pending.get(id);
  if (!item || item.ownerId !== ownerId) throw new DirectConnectionError("This approval is no longer available.", 404);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new DirectConnectionError("Choose a response.");
  const answer = input as FormAnswer;
  if (Object.keys(input).some(key => !["action", "content"].includes(key)) || !["accept", "decline", "cancel"].includes(answer.action)) throw new DirectConnectionError("Choose a valid response.");
  if (answer.action === "accept") {
    const schema = item.form.requestedSchema;
    if (!supportedSchema(schema) || !answer.content || typeof answer.content !== "object" || Array.isArray(answer.content)) throw new DirectConnectionError("This form cannot be submitted. Cancel this approval.");
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    if ((Array.isArray(schema.required) && schema.required.some(key => typeof key !== "string" || !Object.hasOwn(answer.content!, key)))
      || Object.entries(answer.content).some(([key, value]) => !Object.hasOwn(properties, key) || !fieldValid(properties[key], value))) throw new DirectConnectionError("Complete the form using the offered values.");
  } else if (answer.content !== undefined) throw new DirectConnectionError("A dismissed form must not include values.");
  item.settle(structuredClone(answer));
}
export function cancelDirectApprovals(ownerId: string, connectionId: string): void {
  for (const item of [...pending.values()]) if (item.ownerId === ownerId && item.connectionId === connectionId) item.settle({ action: "cancel" });
}
export function waitDirectApproval(ownerId: string, connectionId: string, form: ExternalForm, signal?: AbortSignal): Promise<FormAnswer> {
  if (signal?.aborted) return Promise.resolve({ action: "cancel" });
  if ([...pending.values()].filter(item => item.ownerId === ownerId).length >= 10) throw new DirectConnectionError("Too many pending provider approvals.");
  if (typeof form.message !== "string" || form.message.length > 32_000 || JSON.stringify(form.requestedSchema).length > 32_000) throw new DirectConnectionError("The provider approval form is too large.");
  return new Promise(resolve => {
    const id = randomUUID();
    const abort = () => settle({ action: "cancel" });
    const timer = setTimeout(abort, 10 * 60_000); timer.unref();
    const settle = (answer: FormAnswer) => { if (!pending.delete(id)) return; clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(answer); };
    pending.set(id, { id, ownerId, connectionId, form: structuredClone(form), settle });
    signal?.addEventListener("abort", abort, { once: true });
  });
}
