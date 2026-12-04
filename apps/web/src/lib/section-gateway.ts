import { useLocation } from "@solidjs/router";
import { createStore } from "solid-js/store";
import type { GatewayName } from "../api/gateway";
import type { SectionId } from "./sections";

function createSectionGateways() {
  const [values, setValue] = createStore<Partial<Record<SectionId, GatewayName>>>({});
  return {
    chosen: (section: SectionId) => values[section],
    remember: (section: SectionId, gateway: GatewayName) => setValue(section, gateway),
  };
}

const sessions = new WeakMap<object, ReturnType<typeof createSectionGateways>>();

/** Section preferences live as long as this app router. Pages own the current value in the URL. */
export function useSectionGateways() {
  const location = useLocation();
  let gateways = sessions.get(location);
  if (!gateways) {
    gateways = createSectionGateways();
    sessions.set(location, gateways);
  }
  return gateways;
}
