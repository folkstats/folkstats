import { expect, it } from "vitest";
import {
	privacyHistoryLabelAllowed,
	privacyNameAllowed,
	privacyPathAllowed,
	privacyPlanAllowed,
	privacyValueAllowed,
} from "./privacy.js";

const field = { type: "string", description: "Public resource" } as const;
it("accepts only declared resources in a Privacy plan", () => {
	expect(
		privacyPlanAllowed({
			page_properties: { page_id: field },
			events: {
				outbound_click: {
					description: "Clicked",
					properties: { page_id: field, link_id: field, link_type: field },
				},
			},
		}),
	).toBe(true);
	for (const key of [
		"visitor_id",
		"email",
		"id",
		"customer",
		"url",
		"token",
		"link_id",
		"link_type",
	]) {
		expect(privacyPlanAllowed({ page_properties: { [key]: field } })).toBe(
			false,
		);
	}
	expect(
		privacyPlanAllowed({
			events: {
				signup: { description: "Joined", properties: { user_id: field } },
			},
		}),
	).toBe(false);
	expect(
		privacyPlanAllowed({
			events: {
				signup: {
					description: "Joined",
					properties: { page_id: { ...field, type: "number" } },
				},
			},
		}),
	).toBe(false);
	for (const name of [
		"user_777",
		"visitor_id",
		"session_id",
		"email",
		"email@example.com",
		"__proto__",
		"identify",
		"customer",
		"account_id",
		"name\n",
		"event_123456789",
	]) {
		expect(privacyNameAllowed(name), name).toBe(false);
		expect(
			privacyPlanAllowed({ events: { [name]: { description: "Forbidden" } } }),
		).toBe(false);
	}
});
it("requires distinct short public resource codes and excludes identifying values", () => {
	for (const [key, value] of [
		["page_id", "p_01"],
		["link_id", "l_01"],
		["link_type", "primary"],
		["link_type", "secondary"],
	] as const)
		expect(privacyValueAllowed(key, value), key).toBe(true);
	for (const [key, value] of [
		["page_id", "l_01"],
		["link_id", "p_01"],
		["link_type", "u_01"],
		["page_id", "p_123456789"],
		["page_id", "p_0123456789abcdef"],
		["page_id", "p_user_1"],
		["link_id", "l_mail@test.com"],
		["link_id", `l_${"a".repeat(40)}`],
		["link_type", 3],
		["visitor_id", "p_01"],
	] as const)
		expect(privacyValueAllowed(key, value), key).toBe(false);
});

it("refuses sensitive paths even inside imported labels", () => {
	for (const path of [
		"/users/42",
		"/help/AcCoUnTs/42",
		"/auth/",
		"/reset/one",
		"/profiles-by-id/kim",
		"/customers/kim",
		"/tokens/one",
	]) {
		expect.soft(privacyPathAllowed(path)).toBe(false);
		expect
			.soft(privacyHistoryLabelAllowed("source", `shop.test${path}`))
			.toBe(false);
		expect
			.soft(privacyHistoryLabelAllowed("destination", `shop.test${path}`))
			.toBe(false);
	}
	expect(privacyHistoryLabelAllowed("source", "users/42")).toBe(false);
	expect(privacyHistoryLabelAllowed("source", "Direct / None")).toBe(true);
	expect(privacyPathAllowed("/help/users-guide")).toBe(true);
	expect(privacyPathAllowed("/ids%40example.org")).toBe(false);
});
