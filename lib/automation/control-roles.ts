/** What kind of control a prompt is about. macOS, Windows and Linux name the same one differently. */

const ROLES = {
  button: ["button", "pushbutton", "splitbutton", "togglebutton", "disclosuretriangle"],
  checkbox: ["checkbox"],
  radio: ["radiobutton"],
  textField: ["textfield", "textarea", "searchfield", "edit", "entry"],
  comboBox: ["combobox", "popupbutton"],
  menu: ["menu", "menubar"],
  menuItem: ["menuitem", "menubaritem", "menubutton"],
  link: ["link", "hyperlink"],
  image: ["image", "icon"],
  text: ["statictext", "text", "label"],
  slider: ["slider", "incrementor", "spinner", "spinbutton"],
  tab: ["tab", "tabitem", "pagetab"],
  list: ["list", "listbox", "outline", "tree"],
  listItem: ["listitem", "row", "outlinerow", "treeitem", "dataitem"],
  table: ["table", "datagrid"],
  cell: ["cell", "tablecell"],
  window: ["window", "frame", "dialog", "sheet"],
  document: ["document", "webarea", "documentweb"],
  area: [
    "group",
    "pane",
    "panel",
    "scrollarea",
    "scrollpane",
    "splitgroup",
    "toolbar",
    "layoutarea",
  ],
} as const

export type ControlKind = keyof typeof ROLES

const KINDS = new Map<string, ControlKind>(
  (Object.keys(ROLES) as ControlKind[]).flatMap((kind) =>
    ROLES[kind].map((name) => [name, kind] as const)
  )
)

/** Undefined for a role nobody here knows. */
export function controlKindOf(role: string | undefined): ControlKind | undefined {
  return KINDS.get(
    (role ?? "")
      .toLowerCase()
      .replace(/^ax/, "")
      .replace(/[\s_-]/g, "")
  )
}
