const TIMES = [
	["8:30", "10:15"],
	["10:25", "12:10"],
	["13:00", "14:45"],
	["14:55", "16:40"],
	["16:50", "18:35"],
	["18:45", "20:30"],
	["20:40", "22:25"],
];

function createTimeLabel(text, position) {
	const div = document.createElement("div");
	div.textContent = text;
	Object.assign(div.style, {
		position: "absolute",
		left: "0",
		right: "0",
		fontSize: "12px",
		...position,
	});
	return div;
}

function createPeriodLabel(number) {
	const div = document.createElement("div");
	div.textContent = String(number);
	div.style.fontWeight = "bold";
	return div;
}

const headers = document.querySelectorAll("th.div-table-colomn-period");

TIMES.forEach(([start, end], i) => {
	const th = headers[i + 1];
	if (!th) return;
	th.style.position = "relative";
	th.replaceChildren(
		createTimeLabel(start, { top: "3px" }),
		createPeriodLabel(i + 1),
		createTimeLabel(end, { bottom: "3px" }),
	);
});
