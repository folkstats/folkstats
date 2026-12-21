// Opaque resource IDs supplied by the app. A rename keeps the same ID.
export const profiles = new Map([
	["fern", "p_01"],
	["fern-renamed", "p_01"],
	["moss", "p_02"],
]);

// The application assigns permanent IDs per placement, independent of
// target and display order. Both anchors lead to the same destination.
export const placements = new Map([
	["p_01", { primary: "l_01", secondary: "l_02" }],
	["p_02", { primary: "l_03", secondary: "l_04" }],
]);
