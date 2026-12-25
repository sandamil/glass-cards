import { css, html, nothing } from "lit";
import { Map as MapLibreMap, Marker, NavigationControl } from "maplibre-gl";
import mapLibreCss from "maplibre-gl/dist/maplibre-gl.css?inline";
import { GlassElement } from "../core/glass-element";
import type { BaseCardConfig, HassEntity, HomeAssistant } from "../core/types";
import { registerCard } from "../core/registry";
import { makeEditor } from "../editor/editor";
import { peopleLocatorSpec } from "../editor/specs";
import { tr } from "../i18n";

const DEFAULT_STYLE = "https://tiles.openfreemap.org/styles/liberty";
const DEFAULT_MAX_AGE = 60;

interface LocatorPerson {
  entity: string;
  tracker?: string;
  name?: string;
  picture?: string;
}

interface PeopleLocatorConfig extends BaseCardConfig {
  people: LocatorPerson[];
  title?: string;
  map_style?: string;
  height?: number;
  zoom?: number;
  pitch?: number;
  max_age_minutes?: number;
}

interface PersonView {
  config: LocatorPerson;
  entity: HassEntity;
  tracker?: HassEntity;
  name: string;
  picture?: string;
  state: string;
  label: string;
  longitude?: number;
  latitude?: number;
  accuracy?: number;
  updatedAt?: number;
  fresh: boolean;
}

class GlassPeopleLocator extends GlassElement<PeopleLocatorConfig> {
  private _map?: MapLibreMap;
  private _mapStyle = "";
  private _mapError = "";
  private _mapReady = false;
  private _resizeObserver?: ResizeObserver;
  private _markers = new globalThis.Map<string, Marker>();
  private _selected = 0;
  private _lastFocus = "";

  static getConfigElement() {
    return makeEditor(peopleLocatorSpec);
  }

  static getStubConfig(hass: HomeAssistant) {
    return {
      people: Object.keys(hass.states)
        .filter((id) => id.startsWith("person."))
        .map((entity) => ({ entity })),
    };
  }

  protected override validateConfig(config: PeopleLocatorConfig) {
    if (!Array.isArray(config.people) || !config.people.length) {
      throw new Error("people must list at least one person");
    }
    return config;
  }

  protected override watchedEntities(config: PeopleLocatorConfig) {
    const configured = config.people.flatMap((person) => [person.entity, person.tracker].filter(Boolean) as string[]);
    // HA's person.source points at its currently selected device_tracker; watch trackers
    // too so the fallback follows that source when it changes.
    const trackers = Object.keys(this._hass?.states ?? {}).filter((id) => id.startsWith("device_tracker."));
    return [...new Set([...configured, ...trackers])];
  }

  protected override updated() {
    this._ensureMap();
    this._syncMarkers();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this._resizeObserver?.disconnect();
    this._resizeObserver = undefined;
    this._map?.remove();
    this._map = undefined;
    this._mapReady = false;
    this._markers.clear();
  }

  private _person(config: LocatorPerson): PersonView | undefined {
    const hass = this._hass;
    const entity = hass?.states[config.entity];
    if (!hass || !entity) return undefined;
    const sourceId = config.tracker ??
      (typeof entity.attributes.source === "string" && entity.attributes.source.startsWith("device_tracker.")
        ? entity.attributes.source
        : undefined);
    const tracker = sourceId ? hass.states[sourceId] : undefined;
    const point = (source?: HassEntity) => {
      const rawLat = source?.attributes.latitude;
      const rawLon = source?.attributes.longitude;
      if (
        rawLat === null || rawLat === undefined || rawLon === null || rawLon === undefined ||
        (typeof rawLat === "string" && !rawLat.trim()) || (typeof rawLon === "string" && !rawLon.trim())
      ) return undefined;
      const lat = Number(rawLat);
      const lon = Number(rawLon);
      return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
        ? { latitude: lat, longitude: lon }
        : undefined;
    };
    const position = point(entity) ?? point(tracker);
    const source = point(entity) ? entity : tracker;
    const updatedAt = source ? Date.parse(source.last_updated || source.last_changed || "") : NaN;
    const timestamp = Number.isFinite(updatedAt) ? updatedAt : undefined;
    const age = timestamp === undefined ? Infinity : Date.now() - timestamp;
    const maxAge = Math.max(1, this._config?.max_age_minutes ?? DEFAULT_MAX_AGE) * 60_000;
    const accuracyValue = Number(source?.attributes.gps_accuracy);
    const accuracy = Number.isFinite(accuracyValue) && accuracyValue >= 0 ? accuracyValue : undefined;
    const state = entity.state === "unknown" || entity.state === "unavailable"
      ? tracker?.state ?? entity.state
      : entity.state;
    const labelEntity = (entity.state === "unknown" || entity.state === "unavailable") && tracker ? tracker : entity;
    const label = hass.formatEntityState ? hass.formatEntityState(labelEntity) : state.replaceAll("_", " ");
    return {
      config,
      entity,
      tracker,
      name: config.name ?? entity.attributes.friendly_name ?? config.entity,
      picture: config.picture ?? entity.attributes.entity_picture,
      state,
      label,
      longitude: position?.longitude,
      latitude: position?.latitude,
      accuracy,
      updatedAt: timestamp,
      fresh: !!position && age >= 0 && age <= maxAge,
    };
  }

  private _people(): PersonView[] {
    return (this._config?.people ?? [])
      .map((person) => this._person(person))
      .filter((person): person is PersonView => !!person);
  }

  private _initialCenter(): [number, number] {
    const people = this._people();
    const located = people.find((person) => person.longitude !== undefined && person.latitude !== undefined);
    if (located) return [located.longitude!, located.latitude!];
    const hass = this._hass;
    const lat = Number(hass?.config?.latitude);
    const lon = Number(hass?.config?.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return [lon, lat];
    return [-3.7038, 40.4168];
  }

  private _ensureMap() {
    const container = this.renderRoot.querySelector<HTMLElement>(".map");
    if (!container || !this._config) return;
    const style = this._config.map_style || DEFAULT_STYLE;
    if (this._map) {
      if (style !== this._mapStyle) {
        this._mapStyle = style;
        this._mapReady = false;
        this._map.setStyle(style);
        this._map.once("style.load", () => {
          this._addBuildings();
          this._mapReady = true;
          this._syncMarkers();
        });
      }
      return;
    }
    try {
      this._mapStyle = style;
      this._map = new MapLibreMap({
        container,
        style,
        center: this._initialCenter(),
        zoom: Math.min(19, Math.max(2, this._config.zoom ?? 13)),
        pitch: 0,
        cooperativeGestures: true,
      });
      this._map.addControl(new NavigationControl({ showCompass: true, showZoom: false }), "top-right");
      this._map.on("load", () => {
        this._addBuildings();
        this._mapReady = true;
        this._mapError = "";
        this.requestUpdate();
        this._syncMarkers();
        const first = this._people().find((person) => person.fresh && person.longitude !== undefined && person.latitude !== undefined);
        if (first) this._focus(first, true);
      });
      this._map.on("error", (event) => {
        if (!this._mapReady && event.error?.message) {
          this._mapError = event.error.message;
          this.requestUpdate();
        }
      });
      this._resizeObserver = new ResizeObserver(() => this._map?.resize());
      this._resizeObserver.observe(container);
    } catch (error) {
      this._mapError = error instanceof Error ? error.message : String(error);
    }
  }

  private _addBuildings() {
    const map = this._map;
    if (!map || map.getLayer("glass-people-buildings")) return;
    const layers = map.getStyle()?.layers ?? [];
    const building = layers.find((layer) => (layer as any)["source-layer"] === "building");
    if (!building || !(building as any).source) return;
    const before = layers.find((layer) => layer.type === "symbol")?.id;
    map.addLayer(
      {
        id: "glass-people-buildings",
        type: "fill-extrusion",
        source: (building as any).source,
        "source-layer": (building as any)["source-layer"],
        minzoom: 14,
        filter: ["all", ["==", ["geometry-type"], "Polygon"], ["!=", ["get", "hide_3d"], true]],
        paint: {
          "fill-extrusion-color": "#aebbc7",
          "fill-extrusion-opacity": 0.78,
          "fill-extrusion-height": [
            "interpolate", ["linear"], ["zoom"], 14, 0,
            16, ["coalesce", ["get", "render_height"], ["get", "height"], 9],
          ],
          "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], ["get", "min_height"], 0],
        },
      } as any,
      before,
    );
  }

  private _markerElement(person: PersonView): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "person-marker";
    button.setAttribute("aria-label", person.name);
    const halo = document.createElement("span");
    halo.className = "accuracy-halo";
    const avatar = person.picture ? document.createElement("img") : document.createElement("span");
    if (avatar instanceof HTMLImageElement) {
      avatar.src = person.picture!;
      avatar.alt = "";
      avatar.loading = "lazy";
    } else {
      avatar.textContent = person.name.slice(0, 1).toUpperCase();
    }
    avatar.className = "marker-avatar";
    button.append(halo, avatar);
    button.addEventListener("click", () => {
      const index = this._people().findIndex((item) => item.config.entity === person.config.entity);
      if (index >= 0) this._select(index, true);
    });
    this._styleMarker(button, person);
    return button;
  }

  private _styleMarker(element: HTMLElement, person: PersonView) {
    const accuracy = person.accuracy ?? 50;
    const haloSize = Math.max(34, Math.min(94, 30 + accuracy * 0.55));
    element.style.setProperty("--halo-size", haloSize + "px");
    element.classList.toggle("stale", !person.fresh);
    element.classList.toggle("selected", this._people()[this._selected]?.config.entity === person.config.entity);
  }

  private _syncMarkers() {
    const map = this._map;
    if (!map || !this._mapReady) return;
    const people = this._people();
    const located = people.filter((person) => person.longitude !== undefined && person.latitude !== undefined);
    const ids = new Set(located.map((person) => person.config.entity));
    for (const [id, marker] of this._markers) {
      if (!ids.has(id)) {
        marker.remove();
        this._markers.delete(id);
      }
    }
    for (const person of located) {
      const id = person.config.entity;
      let marker = this._markers.get(id);
      if (!marker) {
        marker = new Marker({ element: this._markerElement(person), anchor: "bottom" })
          .setLngLat([person.longitude!, person.latitude!])
          .addTo(map);
        this._markers.set(id, marker);
      } else {
        marker.setLngLat([person.longitude!, person.latitude!]);
        this._styleMarker(marker.getElement(), person);
      }
    }
  }

  private _focus(person: PersonView, animate = true) {
    if (!this._map || person.longitude === undefined || person.latitude === undefined) return;
    const key = person.config.entity;
    if (!animate && this._lastFocus === key) return;
    this._lastFocus = key;
    this._map.flyTo({
      center: [person.longitude, person.latitude],
      zoom: Math.min(19, Math.max(14, this._config?.zoom ?? 16)),
      pitch: Math.min(70, Math.max(35, this._config?.pitch ?? 58)),
      bearing: -18,
      duration: animate ? 1500 : 850,
      essential: true,
    });
  }

  private _select(index: number, focus = false) {
    this._selected = Math.max(0, Math.min(index, this._people().length - 1));
    this.requestUpdate();
    const person = this._people()[this._selected];
    if (focus && person) this._focus(person);
    this._syncMarkers();
  }

  private _age(person: PersonView): string {
    if (!person.updatedAt) return tr("Time unavailable");
    const minutes = Math.max(0, Math.floor((Date.now() - person.updatedAt) / 60_000));
    if (minutes < 1) return tr("Just updated");
    if (minutes < 60) return tr("Updated {n} min ago", { n: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return tr("Updated {n} h ago", { n: hours });
    return tr("Updated {n} d ago", { n: Math.floor(hours / 24) });
  }

  private _personCard(person: PersonView, index: number) {
    const selected = index === this._selected;
    const located = person.longitude !== undefined && person.latitude !== undefined;
    const status = !located ? tr("No location")
      : !person.fresh ? tr("Location may be outdated")
      : person.label;
    return html`<button class="person-card ${selected ? "active" : ""} ${!located ? "no-location" : ""}" @click=${() => this._select(index, true)}>
      <span class="card-avatar">
        ${person.picture ? html`<img src=${person.picture} alt="" loading="lazy" />` : html`<span>${person.name.slice(0, 1).toUpperCase()}</span>`}
        <i class="presence-dot ${person.fresh && located ? "fresh" : ""}"></i>
      </span>
      <span class="card-copy">
        <b>${person.name}</b>
        <small>${status}</small>
        <small class="updated">${this._age(person)}</small>
      </span>
    </button>`;
  }

  protected override render() {
    if (!this._config || !this._hass) return nothing;
    const people = this._people();
    if (this._selected >= people.length) this._selected = 0;
    const title = this._config.title ?? tr("Locations");
    return html`
      <style>${mapLibreCss}</style>
      <section class="locator" style="--locator-height:${Math.max(300, this._config.height ?? 560)}px">
        <div class="map" role="application" aria-label=${tr("People location map")}></div>
        <header class="topbar">
          <div class="heading">
            <span class="eyebrow">${tr("LIVE LOCATIONS")}</span>
            <strong>${title}</strong>
          </div>
          <span class="count">${people.length} ${tr("people")}</span>
        </header>
        ${this._mapError ? html`<div class="map-error">${tr("Map could not be loaded")}: ${this._mapError}</div>` : nothing}
        <div class="carousel" aria-label=${tr("People")}>
          ${people.map((person, index) => this._personCard(person, index))}
        </div>
      </section>
    `;
  }

  static override styles = [
    GlassElement.styles,
    css`
      :host { display:block; width:100%; max-width:100%; min-width:0; box-sizing:border-box; overflow:hidden; }
      .locator {
        position:relative; display:block; width:100%; max-width:100%; min-width:0; box-sizing:border-box;
        height:var(--locator-height); min-height:300px; overflow:hidden;
        border-radius:26px; isolation:isolate; background:#d8e0e4; color:#15202a;
        box-shadow:0 12px 34px rgba(0,0,0,.16);
      }
      .map { position:absolute; inset:0; background:#d8e0e4; }
      .map::after {
        content:""; position:absolute; inset:0; pointer-events:none; z-index:1;
        background:linear-gradient(180deg,rgba(13,35,38,.22),transparent 25%,transparent 62%,rgba(5,19,29,.18));
      }
      .topbar {
        position:absolute; z-index:3; top:14px; left:14px; right:14px; min-height:66px;
        display:flex; align-items:center; justify-content:space-between; padding:10px 16px;
        border:1px solid rgba(255,255,255,.32); border-radius:20px;
        background:rgba(222,239,231,.72); color:#173b35;
        -webkit-backdrop-filter:blur(22px) saturate(1.35); backdrop-filter:blur(22px) saturate(1.35);
        box-shadow:0 8px 26px rgba(0,0,0,.12),inset 0 1px rgba(255,255,255,.55);
      }
      .heading { display:flex; flex-direction:column; gap:2px; }
      .eyebrow { font-size:9px; font-weight:800; letter-spacing:.16em; opacity:.65; }
      .heading strong { font-size:20px; line-height:1.15; font-weight:750; letter-spacing:-.03em; }
      .count {
        padding:7px 11px; border-radius:999px; background:rgba(255,255,255,.42);
        font-size:11px; font-weight:700; white-space:nowrap;
      }
      .carousel {
        position:absolute; z-index:4; left:14px; right:14px; bottom:14px;
        box-sizing:border-box; width:auto; min-width:0; max-width:calc(100% - 16px);
        display:flex; gap:9px; overflow-x:auto; overflow-y:hidden; padding:8px 0;
        overscroll-behavior-x:contain; touch-action:pan-x;
        border:0; border-radius:0;
        background:transparent; color:#fff;
        -webkit-backdrop-filter:none; backdrop-filter:none;
        box-shadow:none; scrollbar-width:none;
      }
      .carousel::-webkit-scrollbar { display:none; }
      .person-card {
        box-sizing:border-box; flex:0 0 min(205px, 100%);
        width:min(205px, 100%); min-width:0; max-width:100%;
        display:flex; align-items:center; gap:10px;
        padding:8px 12px; border:1px solid transparent; border-radius:15px; text-align:left;
        color:inherit; background:rgba(255,255,255,.075); cursor:pointer; font:inherit;
        transition:background .2s,border-color .2s,opacity .2s,transform .2s;
      }
      .person-card.active { background:rgba(255,255,255,.2); border-color:rgba(255,255,255,.4); }
      .person-card.no-location { opacity:.58; }
      .person-card:active { transform:scale(.98); }
      .card-avatar { position:relative; width:42px; height:42px; flex:none; }
      .card-avatar img,.card-avatar span {
        width:100%; height:100%; border-radius:50%; object-fit:cover; display:grid; place-items:center;
        background:rgba(255,255,255,.2); color:#fff; font-weight:750; font-size:17px;
        border:2px solid rgba(255,255,255,.75);
      }
      .presence-dot {
        position:absolute; width:10px; height:10px; right:-1px; bottom:0; border-radius:50%;
        background:#92999f; border:2px solid #25343d;
      }
      .presence-dot.fresh { background:#45d49b; box-shadow:0 0 9px rgba(69,212,155,.75); }
      .card-copy { display:flex; flex-direction:column; gap:2px; min-width:0; }
      .card-copy b { font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .card-copy small { font-size:10px; opacity:.82; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .card-copy .updated { opacity:.55; font-size:9px; }
      .map-error {
        position:absolute; z-index:5; left:18px; right:18px; top:94px; padding:10px 12px;
        border-radius:12px; background:rgba(130,24,24,.88); color:white; font-size:12px;
      }
      .person-marker {
        position:relative; width:52px; height:60px; padding:0; border:0; background:transparent;
        cursor:pointer; transform:translateY(0); filter:drop-shadow(0 5px 8px rgba(0,0,0,.28));
      }
      .marker-avatar {
        position:absolute; z-index:2; left:6px; top:4px; width:40px; height:40px; border-radius:50%;
        object-fit:cover; display:grid; place-items:center; background:#477b9a; color:white;
        border:3px solid white; box-shadow:0 0 0 2px rgba(25,139,255,.72);
        font:700 15px system-ui;
      }
      .accuracy-halo {
        position:absolute; z-index:1; width:var(--halo-size); height:var(--halo-size);
        left:50%; top:24px; transform:translate(-50%,-50%); border-radius:50%;
        background:rgba(0,145,255,.18); border:1px solid rgba(0,145,255,.5);
        box-shadow:0 0 0 5px rgba(0,145,255,.08),0 0 22px rgba(0,145,255,.22);
      }
      .person-marker.stale { opacity:.42; filter:grayscale(.8); }
      .person-marker.selected .marker-avatar { box-shadow:0 0 0 3px #168cff,0 0 0 8px rgba(22,140,255,.2); }
      .maplibregl-ctrl-top-right { top:88px; right:18px; }
      .maplibregl-ctrl-bottom-right { bottom:126px; right:18px; }
      .maplibregl-ctrl-group { border-radius:13px!important; overflow:hidden; box-shadow:0 4px 16px rgba(0,0,0,.18)!important; }
      @media(max-width:600px) {
        .locator { border-radius:20px; }
        .topbar { top:10px; left:10px; right:10px; min-height:58px; }
        .heading strong { font-size:18px; }
        .carousel { left:8px; right:8px; bottom:8px; max-width:calc(100% - 16px); gap:7px; padding:8px 0; }
        .person-card {
          flex-basis:min(190px, 100%);
          width:min(190px, 100%); min-width:0; padding:7px 9px;
        }
      }
      @media(prefers-reduced-motion:reduce) {
        .person-card { transition:none; }
      }
    `,
  ];
}

registerCard("glass-people-locator", GlassPeopleLocator, {
  name: "Glass – people locator",
  description: "People on a 3D map with a live location carousel.",
});
