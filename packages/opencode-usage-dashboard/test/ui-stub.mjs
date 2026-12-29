// Minimal @opencode/ui test double used by test/gui.test.mjs via module hooks.
function node(kind, props, children = []) {
  return { kind, props: props || {}, children: Array.isArray(children) ? children.filter(Boolean) : [children].filter(Boolean) }
}

const ui = {
  col: (props, children) => node("col", props, children),
  row: (props, children) => node("row", props, children),
  box: (props, children) => node("box", props, children),
  text: (text, props) => node("text", { ...(props || {}), text }),
  icon: (name, props) => node("icon", { ...(props || {}), name }),
  metric: (props) => node("metric", props),
  badge: (props) => node("badge", props),
  select: (props) => node("select", props),
  button: (props) => node("button", props),
  iconButton: (props) => node("iconButton", props),
  checkbox: (props) => node("checkbox", props),
  tabs: (props) => node("tabs", props),
  segmented: (props) => node("segmented", props),
  chart: (props) => node("chart", props),
  virtualList: (props) => node("virtualList", props),
  field: (props) => node("field", props),
  divider: (props) => node("divider", props),
  loader: (props) => node("loader", props),
}

export default ui
