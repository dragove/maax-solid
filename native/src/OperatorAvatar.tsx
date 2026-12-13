import { Image, resource, Text, View } from "nsh";
import { ToolFiles } from "maax-native";
import { core } from "./store";

export function OperatorAvatar(props: { id?: string; name: string }) {
  const image = resource(
    () => {
      const active = core();
      return active && props.id ? { coreId: active.id, id: props.id } : undefined;
    },
    async ({ coreId, id }): Promise<string | null> => JSON.parse(await ToolFiles.avatar(coreId, id)),
  );
  return (
    <View class="size-8 bg-muted rounded items-center justify-center overflow-hidden">
      <If
        when={core() && props.id && image.state() === "ready" ? image() : undefined}
        else={<Text class="text-xs text-muted-foreground">{props.name.slice(0, 1) || "—"}</Text>}
      >
        {(src) => <Image testID={"avatar-" + props.id} src={src()} class="size-8" />}
      </If>
    </View>
  );
}
