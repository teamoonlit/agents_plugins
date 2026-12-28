// Small declarative UI building blocks shared by the dashboard and MCP popover.

import ui from "@opencode/ui"

export const SMALL = Object.freeze({ size: 11, color: "text-weak" as const })
export const TINY = Object.freeze({ size: 10, color: "text-faint" as const })
export const TREND_CHART_HEIGHT = 112
export const TOKEN_CHART_HEIGHT = 120

const CHIP = Object.freeze({
  role: "button" as const,
  h: 22,
  px: 7,
  radius: 5,
  borderWidth: 1,
  align: "center" as const,
  justify: "center" as const,
})

export function Card(props: { k: string; v: string; s: string; value?: number; metric?: boolean }): UiNode {
  const valueNode =
    props.metric && props.value != null
      ? ui.metric({
          value: props.value,
          text: props.v,
          size: 15,
          weight: "semibold",
          lineHeight: 19,
          tracking: -0.2,
          color: "text-strong",
          tabular: true,
        })
      : ui.text(props.v, {
          size: 15,
          weight: "semibold",
          lineHeight: 19,
          tracking: -0.2,
          color: "text-strong",
          noWrap: true,
          truncate: true,
        })
  return ui.col(
    {
      w: "full",
      minW: 0,
      gap: 0,
      pad: 6,
      radius: 7,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
    },
    [
      ui.text(props.k, { size: 10, color: "text-weak", noWrap: true }),
      valueNode,
      ui.text(props.s, { size: 9, color: "text-faint", truncate: true, help: props.s }),
    ],
  )
}

export function KV(k: string, v: string): UiNode {
  return ui.row(
    { grow: 1, minW: 0, gap: 6, justify: "between", align: "center" },
    [
      ui.text(k, { size: 10, color: "text-faint", noWrap: true }),
      ui.text(v, { size: 10, color: "text-base", noWrap: true, truncate: true, help: `${k}: ${v}` }),
    ],
  )
}

export function KVRow(a: UiNode, b: UiNode): UiNode {
  return ui.row({ w: "full", gap: 10, align: "start" }, [a, b])
}

export function DetailBox(children: UiNode[]): UiNode {
  return ui.box({ w: "full", pad: 6, radius: 5, fill: "surface-2", gap: 3 }, children)
}

export function chip(
  label: string,
  active: boolean,
  key: string,
  h: (fn: UiHandler) => UiHandler,
  onPress: UiHandler,
): UiNode {
  return ui.row(
    {
      ...CHIP,
      key,
      label,
      fill: active ? "surface-3" : undefined,
      border: active ? "border-strong" : "border-weak",
      hover: "surface-hover",
      onPress: h(onPress),
    },
    [ui.text(label, { size: 11, color: active ? "text-base" : "text-weak", noWrap: true })],
  )
}

export function readoutItem(label: string, value: string, color: SemanticToken = "text-base"): UiNode {
  return ui.row({ gap: 3, align: "center", shrink: false }, [
    ui.text(label, { size: 10, color: "text-faint", noWrap: true }),
    ui.text(value, { size: 11, color, weight: "medium", noWrap: true, tabular: true }),
  ])
}
