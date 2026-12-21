"use client";

import {
	Activity,
	ChartNoAxesCombined,
	ChevronDown,
	CirclePlus,
	Compass,
	Funnel,
	GitBranch,
	House,
	Layers3,
	ListChecks,
	type LucideIcon,
	Mail,
	Menu,
	MousePointerClick,
	PanelLeft,
	Pin,
	Route,
	Search,
	Settings,
	ShieldCheck,
	Users,
	Wallet,
	X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import {
	type KeyboardEvent,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { hrefWith, shellParams, withTab } from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { useHydrated } from "@/lib/use-hydrated";
import { LiveSignal } from "./live-signal";
import { SiteControls } from "./top-bar";
import "./rail.css";

export type NavItem = {
	label: string;
	path: string[];
	within?: string[][];
	icon?: LucideIcon;
	group?: "settings" | "shortcut" | "founder" | "data";
	keywords?: string;
};

export const NAV_ITEMS: readonly NavItem[] = [
	{ label: "Overview", path: [], icon: House, keywords: "home dashboard" },
	{
		label: "Live",
		path: ["live"],
		icon: Activity,
		keywords: "active visitors globe",
	},
	{
		label: "Acquisition",
		path: ["acquisition"],
		icon: Compass,
		group: "founder",
		keywords: "channels entry pages growth",
	},
	{
		label: "Conversion",
		path: ["conversion"],
		icon: Route,
		group: "founder",
		keywords: "drop off steps goals",
	},
	{
		label: "Changes",
		path: ["changes"],
		icon: GitBranch,
		group: "founder",
		keywords: "before after releases markers",
	},
	{
		label: "Traffic",
		group: "data",
		path: ["traffic"],
		icon: ChartNoAxesCombined,
		keywords: "people bots crawlers agents",
	},
	{
		label: "Visitors",
		group: "data",
		path: ["visitors"],
		within: [["timeline"]],
		icon: Users,
		keywords: "journeys timeline",
	},
	{
		label: "Events",
		group: "data",
		path: ["events"],
		icon: ListChecks,
		keywords: "custom properties tracking plan",
	},
	{
		label: "Funnels",
		group: "data",
		path: ["funnels"],
		icon: Funnel,
		keywords: "conversion goals",
	},
	{
		label: "Revenue",
		group: "data",
		path: ["revenue"],
		icon: Wallet,
		keywords: "payments sales",
	},
	{
		label: "Search",
		group: "data",
		path: ["search"],
		icon: Search,
		keywords: "google search console",
	},
	{
		label: "Entry pages",
		path: [],
		icon: MousePointerClick,
		group: "shortcut",
		keywords: "landing",
	},
	{
		label: "Sources",
		path: [],
		icon: ChartNoAxesCombined,
		group: "shortcut",
		keywords: "referrer",
	},
	{
		label: "Privacy & consent",
		path: ["privacy"],
		icon: ShieldCheck,
		group: "settings",
		keywords: "settings recommendations",
	},
	{
		label: "Email",
		path: ["email"],
		icon: Mail,
		group: "settings",
		keywords: "settings reports delivery",
	},
];

function destination(slug: string, item: NavItem, shell: URLSearchParams) {
	const path = siteHref(slug, ...item.path);
	if (item.path[0] === "live" || item.path[0] === "search") return path;
	if (item.label === "Entry pages")
		return `${hrefWith(path, withTab(shell, "pages", "entry"))}#pages`;
	if (item.label === "Sources")
		return `${hrefWith(path, withTab(shell, "sources", "source"))}#sources`;
	return hrefWith(path, shell);
}

function usePins(key: string) {
	const [pins, setPins] = useState<string[]>(["Entry pages", "Sources"]);
	useEffect(() => {
		try {
			const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
			if (Array.isArray(stored))
				setPins(
					NAV_ITEMS.map((item) => item.label).filter((label) =>
						stored.includes(label),
					),
				);
		} catch {
			/* Storage can be disabled. Keep this view usable. */
		}
	}, [key]);
	function toggle(name: string) {
		const next = pins.includes(name)
			? pins.filter((p) => p !== name)
			: [...pins, name];
		setPins(next);
		try {
			localStorage.setItem(key, JSON.stringify(next));
		} catch {
			/* Tab only. */
		}
	}
	return { pins, toggle };
}

type SiteNavProps = {
	slug: string;
	extended: boolean;
	id?: string;
	items?: readonly NavItem[];
};

/** The nav can hydrate late after another page has already navigated. Redraw it
 * then to patch the active link and filter state. Never reuse pins across sites. */
export function SiteNav(props: SiteNavProps) {
	const hydrated = useHydrated();
	if (props.items?.length === 0) return null;
	return (
		<Rail
			key={`${props.id ?? props.slug}-${hydrated}`}
			{...props}
			id={hydrated ? props.id : undefined}
		/>
	);
}

function Rail({ slug, id, extended, items = NAV_ITEMS }: SiteNavProps) {
	const controls = useContext(SiteControls);
	const pathname = usePathname();
	const shell = shellParams(useSearchParams());
	const pages = items.filter(
		(item) =>
			extended || !(item.path[0] === "visitors" || item.path[0] === "revenue"),
	);
	const dataViews = pages.filter((item) => item.group === "data");
	const founders = pages.filter((item) => item.group === "founder");
	const [dataOpen, setDataOpen] = useState(true);
	const settings = pages.filter((item) => item.group === "settings");
	const reports = pages.filter(
		(item) => item.group !== "settings" && item.label !== "Overview",
	);
	const { pins, toggle } = usePins(`folkstats:pins:${id ?? slug}`);
	const pinned = reports.filter((item) => pins.includes(item.label));
	const [compact, setCompact] = useState(false);
	const [mobile, setMobile] = useState(false);
	const [editing, setEditing] = useState(false);
	const [showSettings, setShowSettings] = useState<boolean | null>(null);
	const [query, setQuery] = useState("");
	const [index, setIndex] = useState(0);
	const [finding, setFinding] = useState(false);
	const finder = useRef<HTMLInputElement>(null);
	const results = useRef<HTMLDivElement>(null);
	const burger = useRef<HTMLButtonElement>(null);
	const edit = useRef<HTMLButtonElement>(null);
	const needle = query.trim().toLowerCase();
	const found = pages.filter((item) =>
		[item.label, item.keywords].join(" ").toLowerCase().includes(needle),
	);
	const onSettings = settings.some(
		(item) => pathname === siteHref(slug, ...item.path),
	);
	const expanded = showSettings ?? onSettings;
	function close() {
		setMobile(false);
		setFinding(false);
		setQuery("");
		setIndex(0);
		setEditing(false);
		setShowSettings(null);
	}
	const openFinder = useCallback(() => {
		setMobile(true);
		setCompact(false);
		setFinding(true);
		setEditing(false);
		requestAnimationFrame(() => finder.current?.focus());
	}, []);
	useEffect(() => {
		function shortcut(event: globalThis.KeyboardEvent) {
			if (
				event.defaultPrevented ||
				event.ctrlKey ||
				event.metaKey ||
				event.altKey ||
				event.key !== "/" ||
				!(event.target instanceof Node)
			)
				return;
			if (
				event.target instanceof Element &&
				event.target.closest(
					'input, textarea, select, [contenteditable], [role="dialog"]',
				)
			)
				return;
			event.preventDefault();
			openFinder();
		}
		document.addEventListener("keydown", shortcut);
		return () => document.removeEventListener("keydown", shortcut);
	}, [openFinder]);
	function handleFinder(event: KeyboardEvent<HTMLInputElement>) {
		if (!found.length) return;
		if (event.key === "Enter") {
			event.preventDefault();
			results.current?.querySelectorAll("a")[index]?.click();
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const next =
				(index + (event.key === "ArrowDown" ? 1 : -1) + found.length) %
				found.length;
			setIndex(next);
			results.current
				?.querySelectorAll("a")
				[next]?.scrollIntoView?.({ block: "nearest" });
		}
	}
	function handleEscape(event: KeyboardEvent) {
		if (event.key !== "Escape" || event.defaultPrevented) return;
		if (finding) {
			setFinding(false);
			setQuery("");
			setIndex(0);
			finder.current?.blur();
		} else if (editing) {
			setEditing(false);
			edit.current?.focus();
		} else if (mobile) {
			close();
			burger.current?.focus();
		}
	}
	function link(
		item: NavItem,
		kind: "page" | "pin" | "result" = "page",
		position = 0,
	) {
		const href = destination(slug, item, shell);
		const path = siteHref(slug, ...item.path);
		const section = item.within?.some(
			(sub) => pathname === siteHref(slug, ...sub),
		);
		const current = kind === "page" && pathname === path;
		const Icon = item.icon ?? House;
		return (
			<Link
				key={item.label}
				href={href}
				prefetch={false}
				onClick={() => {
					if (item.group === "data") setDataOpen(true);
					close();
				}}
				title={item.label}
				aria-label={kind === "pin" ? `Pinned ${item.label}` : item.label}
				aria-describedby={
					kind === "page" && item.label === "Live"
						? "rail-live-summary"
						: undefined
				}
				aria-current={
					current ? "page" : section && kind === "page" ? "true" : undefined
				}
				id={kind === "result" ? `jump-result-${position}` : undefined}
				data-highlight={(kind === "result" && position === index) || undefined}
				className="rail-link"
			>
				<Icon aria-hidden="true" />
				<span className="rail-label">{item.label}</span>
				{kind === "page" && item.label === "Live" && id ? (
					<LiveSignal id={id} onLive={current} />
				) : null}
			</Link>
		);
	}

	return (
		<aside
			aria-label="Site navigation"
			className="signal-rail"
			data-compact={compact}
			data-open={mobile}
			onKeyDown={handleEscape}
		>
			<div className="rail-header">
				<button
					ref={burger}
					type="button"
					className="rail-action rail-mobile"
					aria-expanded={mobile}
					aria-controls="site-pages"
					aria-label={mobile ? "Close navigation" : "Open navigation"}
					onClick={() => (mobile ? close() : setMobile(true))}
				>
					{mobile ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
				</button>
				<div className="rail-wordmark">{controls?.brand}</div>
				<button
					type="button"
					className="rail-action rail-collapse"
					title={compact ? "Expand sidebar" : "Collapse sidebar"}
					aria-label={compact ? "Expand sidebar" : "Collapse sidebar"}
					onClick={() => {
						close();
						setCompact(!compact);
					}}
				>
					<PanelLeft aria-hidden="true" />
				</button>
				<div className="rail-switcher">{controls?.switcher}</div>
			</div>
			<nav id="site-pages" aria-label="Pages">
				<search
					className="rail-finder"
					onBlur={(e) => {
						if (!e.currentTarget.contains(e.relatedTarget)) {
							setFinding(false);
							setQuery("");
							setIndex(0);
						}
					}}
				>
					<button
						type="button"
						className="rail-action rail-expand-search"
						aria-label="Jump to a report or setting"
						title="Jump to…"
						onClick={openFinder}
					>
						<Search aria-hidden="true" />
					</button>
					<label className="rail-search">
						<Search aria-hidden="true" />
						<input
							ref={finder}
							type="search"
							aria-label="Find a page"
							aria-keyshortcuts="/"
							placeholder="Jump to…"
							value={query}
							onFocus={() => setFinding(true)}
							onChange={(e) => {
								setQuery(e.target.value);
								setFinding(true);
								setIndex(0);
							}}
							onKeyDown={handleFinder}
							aria-controls={finding ? "jump-results" : undefined}
							aria-activedescendant={
								finding && found.length ? `jump-result-${index}` : undefined
							}
						/>
						<kbd>/</kbd>
					</label>
					{finding ? (
						<div ref={results} id="jump-results" className="rail-results">
							{found.length === 0 ? (
								<p role="status">No matching pages</p>
							) : (
								found.map((item, k) => link(item, "result", k))
							)}
						</div>
					) : null}
				</search>
				<div className="rail-reports">
					{pages.filter((item) => !item.group).map((item) => link(item))}
					{founders.length ? (
						<>
							<div className="rail-pins-title rail-label mt-3 mb-1">
								Founder reports
							</div>
							{founders.map((item) => link(item))}
						</>
					) : null}
					{dataViews.length ? (
						<>
							<button
								className="rail-link mt-2"
								type="button"
								aria-label="Data views"
								title="Data views"
								aria-expanded={dataOpen}
								onClick={() => setDataOpen(!dataOpen)}
							>
								<Layers3 aria-hidden="true" />
								<span className="rail-label">Data views</span>
								<ChevronDown className="rail-chevron" aria-hidden="true" />
							</button>
							{dataOpen ? (
								<ul className="rail-data" aria-label="Data views">
									{dataViews.map((item) => (
										<li key={item.label}>{link(item)}</li>
									))}
								</ul>
							) : null}
						</>
					) : null}
				</div>
				<div className="rail-pins">
					<div className="rail-pins-title">
						<span className="rail-label">Pinned</span>
						<button
							ref={edit}
							type="button"
							className="rail-action"
							aria-label="Edit pinned reports"
							aria-expanded={editing}
							title="Edit pinned reports"
							onClick={() => {
								setCompact(false);
								setEditing(!editing);
							}}
						>
							{editing ? (
								<X aria-hidden="true" />
							) : (
								<CirclePlus aria-hidden="true" />
							)}
						</button>
					</div>
					{editing ? (
						<div className="rail-editor">
							{reports.map((item) => (
								<button
									type="button"
									key={item.label}
									aria-pressed={pins.includes(item.label)}
									aria-label={
										(pins.includes(item.label) ? "Unpin " : "Pin ") + item.label
									}
									className="rail-link"
									onClick={() => toggle(item.label)}
								>
									<Pin aria-hidden="true" />
									{item.label}
								</button>
							))}
						</div>
					) : null}
					{pinned.map((item) => link(item, "pin"))}
				</div>
				<div className="rail-foot">
					<button
						type="button"
						className="rail-link"
						title="Site settings"
						aria-label="Site settings"
						aria-expanded={expanded}
						onClick={() => {
							setShowSettings(!expanded);
							setCompact(false);
						}}
					>
						<Settings aria-hidden="true" />
						<span className="rail-label">Site settings</span>
						<ChevronDown className="rail-chevron" aria-hidden="true" />
					</button>
					{expanded ? settings.map((item) => link(item)) : null}
				</div>
			</nav>
			<div className="rail-account">
				{controls?.theme}
				{controls?.signOut}
			</div>
		</aside>
	);
}
