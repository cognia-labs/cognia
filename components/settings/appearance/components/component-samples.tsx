"use client"

/**
 * Every component of Settings → Appearance → Components as a small picture.
 *
 * Controls are the real ones. What opens over the page or belongs to a
 * conversation cannot be mounted here, so it is drawn with the same classes and
 * marked `data-component-sample` (its pieces `data-sample-part`), which the
 * generated rules match next to the real thing. A picture never carries a
 * component's `data-slot`: tests and other styles go by those.
 */
import { createContext, useContext, type ComponentProps, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  CheckIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  FolderIcon,
  InfoIcon,
  LinkIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  Trash2Icon,
  TriangleAlertIcon,
  WrenchIcon,
} from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenuShortcut } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { userBubbleClass } from "@/lib/chat/message-bubble"
import { cn } from "@/lib/utils"
import type { ComponentStyleKey } from "@cognia/plugin-contract/types/appearance/index"

interface SampleView {
  /** More of it, for the large preview. */
  detail: boolean
  /** Play what it does as it opens. */
  animate: boolean
  /** Where toasts appear. */
  toastPosition: string
}

const View = createContext<SampleView>({
  detail: false,
  animate: false,
  toastPosition: "bottom-right",
})

const useSampleText = () => useTranslations("settings.appearance.componentCustomize.samples")

/** What fills the frame instead of sitting in the middle of it. */
const FULL_FRAME: ReadonlySet<ComponentStyleKey> = new Set([
  "dialog",
  "alertDialog",
  "sheet",
  "drawer",
])

/** How much a picture shrinks to fit a tile. Everything else takes 0.85. */
const TILE_ZOOM: Partial<Record<ComponentStyleKey, number>> = {
  popover: 0.66,
  hoverCard: 0.7,
  command: 0.66,
  dialog: 0.6,
  alertDialog: 0.6,
  sheet: 0.6,
  drawer: 0.6,
  table: 0.74,
  aiCodeBlock: 0.74,
  aiTerminal: 0.74,
}

// The same in every language.
const FILE_NAME = "report.docx"
const CODE_LANGUAGE = "python"

const ROW = "flex items-center gap-2"
const MUTED = "text-xs text-muted-foreground"
const OVERLAY = "border border-cs-line bg-popover text-popover-foreground shadow-(--overlay-shadow)"
const OPENING = "animate-in fade-in-0 zoom-in-95 duration-300"
const MENU_ROW =
  "flex items-center gap-2 rounded-sm px-2 py-[calc(--spacing(1.5)*var(--cs-pad,1))] text-sm whitespace-nowrap data-highlighted:bg-accent data-highlighted:text-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0 [&_svg:not([class*='text-'])]:text-muted-foreground"

/** The element the rules of a component that is only drawn here go to. */
function Sample({
  of,
  opens = false,
  className,
  ...props
}: ComponentProps<"div"> & { of: ComponentStyleKey; opens?: boolean }) {
  const { animate } = useContext(View)
  return (
    <div
      data-component-sample={of}
      className={cn(className, opens && animate && OPENING)}
      {...props}
    />
  )
}

function MenuRow({
  of,
  highlighted = false,
  icon,
  shortcut,
  children,
}: {
  of: "dropdownMenu" | "select" | "command"
  highlighted?: boolean
  icon?: ReactNode
  shortcut?: string
  children: ReactNode
}) {
  return (
    <div
      data-sample-part={`${of}.row`}
      data-highlighted={highlighted ? "" : undefined}
      className={MENU_ROW}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {shortcut ? <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut> : null}
    </div>
  )
}

/** A page for something to open over. */
function PageLines() {
  return (
    <div className="absolute inset-0 space-y-2.5 p-5">
      {["w-1/3", "w-4/5", "w-3/5", "w-2/3", "w-1/2"].map((width) => (
        <div key={width} className={cn("h-2 rounded-full bg-muted", width)} />
      ))}
    </div>
  )
}

function OverPage({ of, children }: { of: ComponentStyleKey; children: ReactNode }) {
  return (
    <>
      <PageLines />
      <div data-sample-part={`${of}.overlay`} className="absolute inset-0 bg-black/50" />
      {children}
    </>
  )
}

function DialogSample({
  of,
  title,
  body,
  children,
}: {
  of: "dialog" | "alertDialog"
  title: string
  body: string
  children: ReactNode
}) {
  return (
    <OverPage of={of}>
      <div className="absolute inset-0 grid place-items-center p-4">
        <Sample
          of={of}
          opens
          className={cn(OVERLAY, "w-72 rounded-xl p-[calc(--spacing(5)*var(--cs-pad,1))]")}
        >
          <p className="text-[15px] font-semibold">{title}</p>
          <p className="mt-1.5 text-sm text-muted-foreground">{body}</p>
          <div className={cn(ROW, "mt-4 justify-end")}>{children}</div>
        </Sample>
      </div>
    </OverPage>
  )
}

const TOAST_PLACE: Record<string, string> = {
  "bottom-right": "items-end justify-end",
  "top-right": "items-start justify-end",
  "bottom-center": "items-end justify-center",
  "top-center": "items-start justify-center",
}

const SAMPLES: Record<ComponentStyleKey, () => ReactNode> = {
  button: function ButtonSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <div className="space-y-2.5">
        <div className={ROW}>
          <Button size="sm">{t("send")}</Button>
          <Button size="sm" variant="secondary">
            {t("draft")}
          </Button>
          {detail ? (
            <Button size="sm" variant="ghost">
              {t("cancel")}
            </Button>
          ) : null}
        </div>
        {detail ? (
          <>
            <div className={ROW}>
              <Button size="sm">
                <PlusIcon />
                {t("new")}
              </Button>
              <Button size="sm" variant="outline">
                <DownloadIcon />
                {t("export")}
              </Button>
              <Button size="sm" variant="destructive">
                {t("delete")}
              </Button>
            </div>
            <div className={ROW}>
              <Button size="sm" disabled>
                {t("sending")}
              </Button>
              <Button size="sm" variant="secondary" disabled>
                {t("unavailable")}
              </Button>
            </div>
          </>
        ) : null}
      </div>
    )
  },
  input: function InputSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <div className="w-full max-w-60 space-y-2.5">
        <Input readOnly value="" placeholder={t("title")} className="h-8" />
        {/* Looks as if it is being typed in, which nothing here can be. */}
        <Input
          readOnly
          data-sample-focus=""
          value={t("typed")}
          className="h-8 border-(--control-edge-focus) ring-4 ring-(--control-halo)"
        />
        {detail ? <Input readOnly disabled value={t("unavailable")} className="h-8" /> : null}
      </div>
    )
  },
  switch: function SwitchSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    if (!detail) {
      return (
        <div className={ROW}>
          <Switch checked />
          <Switch checked={false} />
        </div>
      )
    }
    return (
      <div className="w-full max-w-60 space-y-3 text-sm">
        {(["notify", "retry", "quiet"] as const).map((key) => (
          <div key={key} className={cn(ROW, "justify-between")}>
            {t(key)}
            <Switch checked={key !== "retry"} />
          </div>
        ))}
      </div>
    )
  },
  checkbox: function CheckboxSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    const radio = (
      <RadioGroup value="a" className="flex gap-3">
        <span className={ROW}>
          <RadioGroupItem value="a" />
          {detail ? t("byName") : null}
        </span>
        {detail ? (
          <span className={ROW}>
            <RadioGroupItem value="b" />
            {t("byDate")}
          </span>
        ) : null}
      </RadioGroup>
    )
    if (!detail) {
      return (
        <div className={cn(ROW, "gap-3")}>
          <Checkbox checked />
          <Checkbox checked={false} />
          {radio}
        </div>
      )
    }
    return (
      <div className="space-y-3 text-sm">
        <span className={ROW}>
          <Checkbox checked />
          {t("keepCopy")}
        </span>
        <span className={ROW}>
          <Checkbox checked={false} />
          {t("includeHidden")}
        </span>
        {radio}
      </div>
    )
  },
  badge: function BadgeSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <div className="space-y-2.5">
        <div className={ROW}>
          <Badge variant="success">{t("done")}</Badge>
          <Badge variant="secondary">{t("draftBadge")}</Badge>
          {detail ? <Badge variant="warning">{t("waiting")}</Badge> : null}
        </div>
        {detail ? (
          <div className={ROW}>
            <Badge>{t("new")}</Badge>
            <Badge variant="outline">{t("count")}</Badge>
            <Badge variant="destructive">{t("failed")}</Badge>
          </div>
        ) : null}
      </div>
    )
  },
  tabs: function TabsSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <Tabs value="a">
        <TabsList>
          <TabsTrigger value="a">{t("overview")}</TabsTrigger>
          <TabsTrigger value="b">{t("files")}</TabsTrigger>
          {detail ? <TabsTrigger value="c">{t("history")}</TabsTrigger> : null}
        </TabsList>
      </Tabs>
    )
  },
  slider: function SliderSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <div className="w-full max-w-60 space-y-5 text-sm">
        <div className="space-y-2.5">
          {detail ? <p>{t("temperature")}</p> : null}
          <Slider value={[62]} aria-label={t("temperature")} />
        </div>
        {detail ? (
          <div className="space-y-2.5">
            <p>{t("volume")}</p>
            <Slider value={[30]} aria-label={t("volume")} />
          </div>
        ) : null}
      </div>
    )
  },

  card: function CardSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <Sample
        of="card"
        className="w-full max-w-64 rounded-stage border border-cs-line bg-(--surface-bg) p-[calc(--spacing(4)*var(--cs-pad,1))] text-card-foreground shadow-(--card-shadow) [--surface-bg:var(--card)]"
      >
        <p className="text-sm font-medium">{t("report")}</p>
        <p className={MUTED}>{t("reportNote")}</p>
        {detail ? (
          <div className={cn(ROW, "mt-3.5")}>
            <Button size="sm" variant="secondary">
              {t("open")}
            </Button>
            <Badge variant="success">{t("done")}</Badge>
          </div>
        ) : null}
      </Sample>
    )
  },
  alert: function AlertSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <div className="w-full max-w-72 space-y-2.5">
        <Alert>
          <InfoIcon />
          <AlertTitle>{t("alertTitle")}</AlertTitle>
          {detail ? <AlertDescription>{t("alertBody")}</AlertDescription> : null}
        </Alert>
        {detail ? (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertTitle>{t("alertFailed")}</AlertTitle>
          </Alert>
        ) : null}
      </div>
    )
  },
  table: function TableSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    const rows = [
      [FILE_NAME, "84 KB"],
      ["sales.csv", "12 KB"],
      ["notes.md", "3 KB"],
      ["plan.pdf", "1.2 MB"],
    ]
    return (
      <Table className={detail ? undefined : "min-w-44"}>
        <TableHeader>
          <TableRow>
            <TableHead>{t("fileName")}</TableHead>
            <TableHead className="text-right">{t("size")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.slice(0, detail ? 3 : 2).map(([name, size]) => (
            <TableRow key={name}>
              <TableCell>{name}</TableCell>
              <TableCell className="text-right tabular-nums">{size}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    )
  },
  sidebar: function SidebarSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    const rows = [
      { icon: <MessageSquareIcon />, label: t("weekly"), active: true },
      { icon: <MessageSquareIcon />, label: t("trip") },
      { icon: <FolderIcon />, label: t("files") },
      { icon: <SettingsIcon />, label: t("settings") },
    ]
    return (
      <div className="absolute inset-0 flex">
        <div data-sample-part="sidebar.edge" className="h-full w-44 border-r">
          <Sample
            of="sidebar"
            className="h-full space-y-0.5 bg-sidebar p-2 text-sidebar-foreground"
          >
            {rows.slice(0, detail ? 4 : 3).map(({ icon, label, active }) => (
              <div
                key={label}
                data-sample-part="sidebar.row"
                data-active={active ?? false}
                className="flex h-[calc(--spacing(6)+--spacing(2)*var(--cs-pad,1))] items-center gap-2 rounded-md px-2 text-sm data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground"
              >
                {icon}
                <span className="truncate">{label}</span>
              </div>
            ))}
          </Sample>
        </div>
      </div>
    )
  },

  dropdownMenu: function MenuSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <Sample
        of="dropdownMenu"
        opens
        className={cn(
          OVERLAY,
          "max-w-full min-w-44 rounded-md p-[calc(--spacing(1)*var(--cs-pad,1))]"
        )}
      >
        <MenuRow of="dropdownMenu" icon={<CopyIcon />} shortcut="⌘C">
          {t("copy")}
        </MenuRow>
        <MenuRow of="dropdownMenu" icon={<PencilIcon />} shortcut="F2" highlighted>
          {t("rename")}
        </MenuRow>
        {detail ? (
          <MenuRow of="dropdownMenu" icon={<Trash2Icon />}>
            {t("delete")}
          </MenuRow>
        ) : null}
      </Sample>
    )
  },
  select: function SelectSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <Sample of="select" opens className={cn(OVERLAY, "max-w-full min-w-40 rounded-md")}>
        <div data-sample-part="select.list" className="p-[calc(--spacing(1)*var(--cs-pad,1))]">
          <MenuRow of="select" icon={<CheckIcon className="text-current" />}>
            {t("byName")}
          </MenuRow>
          <MenuRow of="select" icon={<span className="size-4" />} highlighted>
            {t("byDate")}
          </MenuRow>
          {detail ? (
            <MenuRow of="select" icon={<span className="size-4" />}>
              {t("bySize")}
            </MenuRow>
          ) : null}
        </div>
      </Sample>
    )
  },
  popover: function PopoverSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <Sample
        of="popover"
        opens
        className={cn(OVERLAY, "max-w-full w-60 rounded-md p-[calc(--spacing(4)*var(--cs-pad,1))]")}
      >
        <p className="text-sm font-medium">{t("shareTitle")}</p>
        <p className={cn(MUTED, "mt-1")}>{t("shareBody")}</p>
        {detail ? (
          <Button size="sm" className="mt-3">
            <LinkIcon />
            {t("copyLink")}
          </Button>
        ) : null}
      </Sample>
    )
  },
  hoverCard: function HoverCardSample() {
    const t = useSampleText()
    return (
      <Sample
        of="hoverCard"
        opens
        className={cn(
          OVERLAY,
          ROW,
          "max-w-full w-56 gap-3 rounded-md p-[calc(--spacing(4)*var(--cs-pad,1))]"
        )}
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted">
          <FileTextIcon className="size-4 text-muted-foreground" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">{FILE_NAME}</span>
          <span className={cn(MUTED, "block truncate")}>{t("edited")}</span>
        </span>
      </Sample>
    )
  },
  command: function CommandSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <Sample
        of="command"
        opens
        className={cn(OVERLAY, "max-w-full w-64 overflow-hidden rounded-xl")}
      >
        <div className={cn(ROW, "h-10 border-b px-3 text-sm text-muted-foreground")}>
          <SearchIcon className="size-4 shrink-0 opacity-50" />
          <span className="truncate">{t("searchAnything")}</span>
        </div>
        <div data-sample-part="command.group" className="p-[calc(--spacing(1)*var(--cs-pad,1))]">
          <MenuRow of="command" icon={<PlusIcon />} shortcut="⌘N" highlighted>
            {t("newChat")}
          </MenuRow>
          {detail ? (
            <MenuRow of="command" icon={<SettingsIcon />} shortcut="⌘,">
              {t("openSettings")}
            </MenuRow>
          ) : null}
        </div>
      </Sample>
    )
  },
  tooltip: function TooltipSample() {
    const t = useSampleText()
    return (
      <Sample
        of="tooltip"
        opens
        className="rounded-md bg-foreground px-3 py-1.5 text-xs text-background"
      >
        {t("tooltip")}
      </Sample>
    )
  },
  toast: function ToastSample() {
    const t = useSampleText()
    const { detail, toastPosition } = useContext(View)
    const toast = (
      <Sample
        of="toast"
        className="flex items-center gap-2 rounded-(--border-radius) border border-l-[3px] border-(--normal-border) border-l-success bg-(--normal-bg) px-3.5 py-3 text-[13px] whitespace-nowrap text-popover-foreground shadow-[0_1px_2px_rgba(0,0,0,0.05),0_8px_24px_-8px_rgba(0,0,0,0.18)] [--border-radius:var(--radius)] [--normal-bg:var(--popover)] [--normal-border:var(--border)]"
      >
        <CircleCheckIcon className="size-4 shrink-0 text-success" />
        {t("saved")}
      </Sample>
    )
    if (!detail) return toast
    return (
      <div className={cn("absolute inset-0 flex p-3", TOAST_PLACE[toastPosition])}>{toast}</div>
    )
  },

  dialog: function DialogPicture() {
    const t = useSampleText()
    return (
      <DialogSample of="dialog" title={t("dialogTitle")} body={t("dialogBody")}>
        <Button size="sm" variant="outline">
          {t("cancel")}
        </Button>
        <Button size="sm">{t("export")}</Button>
      </DialogSample>
    )
  },
  alertDialog: function AlertDialogPicture() {
    const t = useSampleText()
    return (
      <DialogSample of="alertDialog" title={t("confirmTitle")} body={t("confirmBody")}>
        <Button size="sm" variant="outline">
          {t("cancel")}
        </Button>
        <Button size="sm" variant="destructive">
          {t("delete")}
        </Button>
      </DialogSample>
    )
  },
  sheet: function SheetSample() {
    const t = useSampleText()
    return (
      <OverPage of="sheet">
        <Sample
          of="sheet"
          data-side="right"
          className="absolute inset-y-0 right-0 w-1/2 min-w-44 rounded-l-[var(--cs-radius,0px)] bg-background shadow-(--overlay-shadow)"
        >
          <div
            data-sample-part="sheet.inner"
            className="space-y-2.5 p-[calc(--spacing(4)*var(--cs-pad,1))]"
          >
            <p className="text-sm font-semibold">{t("filter")}</p>
            <Input readOnly value="" placeholder={t("fileName")} className="h-8" />
            <Input readOnly value="" placeholder={t("size")} className="h-8" />
            <Button size="sm">{t("apply")}</Button>
          </div>
        </Sample>
      </OverPage>
    )
  },
  drawer: function DrawerSample() {
    const t = useSampleText()
    return (
      <OverPage of="drawer">
        <Sample
          of="drawer"
          className="absolute inset-x-[16%] bottom-0 rounded-t-lg border-t bg-background"
        >
          <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-muted-foreground/30" />
          <div
            data-sample-part="drawer.inner"
            className="space-y-2.5 p-[calc(--spacing(4)*var(--cs-pad,1))] text-sm"
          >
            <p className="font-semibold">{t("more")}</p>
            <p className={ROW}>
              <LinkIcon className="size-4 text-muted-foreground" />
              {t("copyLink")}
            </p>
            <p className={ROW}>
              <PencilIcon className="size-4 text-muted-foreground" />
              {t("rename")}
            </p>
          </div>
        </Sample>
      </OverPage>
    )
  },

  aiMessage: function MessageSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <div className="group is-user flex w-full flex-col items-end gap-2">
        {detail ? (
          <Sample of="aiMessage" className={cn("max-w-[88%] text-sm", userBubbleClass("hybrid"))}>
            {t("question")}
          </Sample>
        ) : null}
        <Sample of="aiMessage" className={cn("max-w-[88%] text-sm", userBubbleClass("hybrid"))}>
          {t("followUp")}
        </Sample>
      </div>
    )
  },
  aiTool: function ToolSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    const row = (icon: ReactNode, label: string) => (
      <Sample
        of="aiTool"
        className="flex items-center gap-1.5 rounded-md px-1.5 py-[calc(--spacing(1)*var(--cs-pad,1))] text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0"
      >
        {icon}
        <span className="truncate">{label}</span>
      </Sample>
    )
    return (
      <div className="w-full max-w-64 space-y-1.5">
        {row(<WrenchIcon />, t("toolGroup"))}
        {detail ? row(<FileTextIcon />, t("toolRead")) : null}
        {detail ? row(<ChevronRightIcon />, t("toolMore")) : null}
      </div>
    )
  },
  aiCodeBlock: function CodeSample() {
    const { detail } = useContext(View)
    return (
      <Sample
        of="aiCodeBlock"
        className="w-full max-w-72 overflow-hidden rounded-lg border bg-[color-mix(in_oklab,var(--muted)_60%,var(--card))] text-card-foreground"
      >
        {detail ? (
          <div className="flex h-8 items-center border-b bg-muted/50 px-3 text-xs text-muted-foreground">
            {CODE_LANGUAGE}
          </div>
        ) : null}
        <pre
          data-sample-part="aiCodeBlock.body"
          className="p-[calc(--spacing(4)*var(--cs-pad,1))] font-mono text-xs leading-relaxed"
        >
          {detail
            ? "def greet(name):\n    name = name.strip()\n    return f'Hi {name}'"
            : "def greet(name):\n    return name"}
        </pre>
      </Sample>
    )
  },
  aiArtifact: function OutputSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <Sample
        of="aiArtifact"
        className="w-full max-w-72 rounded-xl border border-border/80 bg-background shadow-(--elevation-1)"
      >
        <div
          data-sample-part="aiArtifact.inner"
          className={cn(
            ROW,
            "gap-2.5 px-[calc(--spacing(3)*var(--cs-pad,1))] py-[calc(--spacing(2)*var(--cs-pad,1))]"
          )}
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted">
            <FileTextIcon className="size-4 text-muted-foreground" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{t("report")}</span>
            <span className={cn(MUTED, "block truncate")}>{t("justMade")}</span>
          </span>
          {detail ? (
            <Button size="sm" variant="secondary">
              {t("open")}
            </Button>
          ) : null}
        </div>
      </Sample>
    )
  },
  aiTerminal: function TerminalSample() {
    const t = useSampleText()
    const { detail } = useContext(View)
    return (
      <Sample
        of="aiTerminal"
        className="w-full max-w-72 overflow-hidden rounded-md border border-l-2 bg-muted/40 font-mono text-xs"
      >
        {detail ? (
          <div className="border-b px-2 py-0.5 text-2xs text-muted-foreground">{t("output")}</div>
        ) : null}
        <pre
          data-sample-part="aiTerminal.body"
          className="px-[calc(--spacing(2.5)*var(--cs-pad,1))] py-[calc(--spacing(1.5)*var(--cs-pad,1))] leading-relaxed"
        >
          <span className="text-muted-foreground select-none">$ </span>
          {detail ? "ls reports\nq1.csv  q2.csv  q3.csv\nsummary.md" : "ls reports\nq1.csv  q2.csv"}
        </pre>
      </Sample>
    )
  },
}

export interface ComponentSampleProps extends Partial<SampleView> {
  id: ComponentStyleKey
}

/**
 * One component, centred in the nearest positioned box. Nothing in it can be
 * used, so whoever places it makes it `inert` and names it in words.
 */
export function ComponentSample({
  id,
  detail = false,
  animate = false,
  toastPosition = "bottom-right",
}: ComponentSampleProps) {
  const Picture = SAMPLES[id]
  const fills = FULL_FRAME.has(id) || id === "sidebar" || (id === "toast" && detail)
  return (
    <View.Provider value={{ detail, animate, toastPosition }}>
      <div
        className={cn(
          "absolute inset-0",
          !fills && "grid grid-cols-1 place-items-center overflow-hidden px-4 py-3"
        )}
        style={detail ? undefined : { zoom: TILE_ZOOM[id] ?? 0.85 }}
      >
        <Picture />
      </div>
    </View.Provider>
  )
}
