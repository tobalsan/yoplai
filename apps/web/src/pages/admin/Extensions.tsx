import { ExtensionIcon } from "./ExtensionIcon";
import { ExtensionSettings, useExtensionSettings } from "./ExtensionSettings";
import { ReleaseCatalog } from "./ReleaseCatalog";

export default function AdminExtensionsPage() {
  const settings = useExtensionSettings();
  return (
    <ExtensionSettings kind="extensions" settings={settings}>
      <div hidden={settings.visibility()}>
        <ReleaseCatalog gateway={settings.gateway()} ready={settings.choice.ready()} canWrite={settings.canWrite()} icon={(src) => <ExtensionIcon src={src} />} />
      </div>
    </ExtensionSettings>
  );
}
