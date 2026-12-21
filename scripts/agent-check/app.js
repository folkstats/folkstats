const key = "studio.measure";
window.preferences = {
	read: () => sessionStorage.getItem(key),
	change(value) {
		sessionStorage.setItem(key, value);
		document.querySelector("#choice").textContent = value;
		window.dispatchEvent(new Event("preferencechange"));
	},
};
document.querySelector("#allow").onclick = () => preferences.change("allow");
document.querySelector("#deny").onclick = () => preferences.change("deny");
document.querySelector("#choice").textContent =
	preferences.read() ?? "No choice yet";
document.querySelector("#signup").onclick = () => {
	document.querySelector("#result").textContent = "Signed up";
	window.dispatchEvent(new Event("signedup"));
};
