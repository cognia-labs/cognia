/* v3 Pages 07, 08, 09 — Full Settings Depth + 6-Scenario Edge-Case Engine */

window.PAGE_RENDERERS = window.PAGE_RENDERERS || {}

/* ==========================================================================
   PAGE 07 · 远程桌面查看器、协助同意流与受控传输 (/devices/remote-desktop)
   ========================================================================== */
window.PAGE_RENDERERS[7] = {
  renderBefore(state) {
    const busy = !!state.p7Busy
    return `
      <div class="rd-shell">
        <div class="rd-header">
          <div class="row">
            <button class="rd-btn" data-nav-page="3">${ICONS.arrowLeft} 返回设备</button>
            <strong style="font-size:13.5px; color:#f8fafc;">desk_91a</strong>
            <span style="font-size:11.5px; color:#94a3b8;">经由 org-host-bj-01</span>
            <span class="badge badge-default" style="background:#f8fafc; color:#0f172a;">控制中</span>
            <span class="badge badge-success">已连接</span>
          </div>
          <div class="row issue-target">
            ${pin("P7-1", "托管桌面恒传 acquire(true) 静默踢掉原控制者", "pin-below")}
            <button class="rd-btn" data-act="p7-toggle-busy">模拟冲突</button>
            <button class="rd-btn primary">停止控制</button>
            <button class="rd-btn">缩放以适应</button>
            <button class="rd-btn">${ICONS.maximize} 全屏</button>
            <button class="rd-btn danger">断开</button>
          </div>
        </div>

        ${
          busy
            ? `
          <div style="padding:8px 14px; background:#3a280a; border-bottom:1px solid #92400e; color:#fde68a; font-size:12px;" class="row-between">
            <span>其他会话正在控制。要接管吗？</span>
            <div class="row"><button class="rd-btn danger">接管</button><button class="rd-btn">只读查看</button></div>
          </div>
        `
            : ""
        }

        <div class="rd-body">
          <div class="rd-stage issue-target xray-pad">
            ${pin("P7-2", "缺观众/控制者/剩余倒计时/一键撤销/编码前裁剪 (P7-4 切账号不断流)", "pin-inside")}
            <div class="grid-2" style="gap:14px; margin-top:4px;">
              <div class="rd-win">
                <div class="rd-win-bar"><span>Chrome — internal-risk.acme.com</span><span>● ● ●</span></div>
                <div class="rd-win-body">
                  <div>User: member-a@acme.internal · Role: Risk-Lead</div>
                  <div>Cookie: <span style="color:#f87171;">session_id=tok_demo_9f2a8c…</span></div>
                  <div style="margin-top:8px; padding:6px 8px; background:#2b2113; border:1px solid #854d0e; border-radius:6px; color:#fde047;">
                    [桌面通知] 飞书消息：Q4 绩效与薪酬调整方案.xlsx 已发送
                  </div>
                </div>
              </div>
              <div class="rd-win">
                <div class="rd-win-bar"><span>Terminal — /home/cua</span><span>bash</span></div>
                <div class="rd-win-body">
                  <div>cua@desk-91a:~$ ls -la ~</div>
                  <div style="color:#4ade80;">.ssh/  .env.local  browser-profile/  risk-engine/</div>
                  <div style="margin-top:6px; color:#94a3b8;">cua@desk-91a:~$ npm run test:risk</div>
                  <div>✓ 24 passed (1.8s)</div>
                </div>
              </div>
            </div>
            <div class="row-between" style="font-size:11px; color:#64748b;">
              <span>此视图可见时，桌面截图约每秒刷新一次。</span>
              <span>桌面 ID：desk_91a · 协议 RFB/1.0</span>
            </div>
          </div>

          <aside class="rd-dock">
            <div class="col issue-target xray-pad" style="padding:4px;">
              ${pin("P7-3", "未锁受控目录 · 缺 32M/256M 限额 · 传输夺权", "pin-inside")}
              <strong class="text-xs">${ICONS.upload} 文件</strong>
              <span class="text-2xs muted">在桌面的主目录（/home/cua）内上传或下载一个最多 8 MiB 的二进制文件。每次传输需要独占控制。</span>
              <div class="field"><label>沙箱内已存在的目录</label><input class="input input-sm mono" value="/home/cua" /></div>
              <button class="btn btn-outline btn-xs">${ICONS.upload} 选择文件并上传</button>
              <div class="field"><label>沙箱内的文件路径</label><input class="input input-sm mono" value="/etc/passwd" /></div>
              <button class="btn btn-outline btn-xs">${ICONS.download} 下载文件</button>
            </div>
            <div style="height:1px; background:var(--border);"></div>
            <div class="col issue-target" style="padding:4px;">
              ${pin("P7-1", "剪贴板读写未分权且调用 acquire(true) 踢人")}
              <strong class="text-xs">${ICONS.clipboard} 剪贴板</strong>
              <span class="text-2xs muted">手动传输文本（最多 1 MiB），每次操作需要独占控制。</span>
              <textarea class="textarea" placeholder="在此输入要发送到桌面剪贴板的文本…"></textarea>
              <button class="btn btn-outline btn-xs">读取桌面剪贴板</button>
              <button class="btn btn-outline btn-xs">将文本发送到桌面剪贴板</button>
            </div>
          </aside>
        </div>

        <div class="rd-footer">
          <span>直接连接该服务器的客户端不受 Cognia 管理。</span>
          <span>外部控制台 / RustDesk：权限由提供方管理</span>
        </div>
      </div>
    `
  },

  renderAfter(state) {
    const sc = state.scenario || "normal"
    const viewMode = state.p7ViewMode || "crop" // "crop" | "clean-guest" | "wizard"
    const illegalPreempt = !!state.p7Preempt || sc === "recovery-edge"
    const lockedCut = !!state.p7LockedCut || sc === "offline-revoked"
    const chInput = !!state.p7ChInput
    const chUp = !!state.p7ChUp
    const chDown = !!state.p7ChDown
    const chClipW = !!state.p7ChClipW
    const chClipR = !!state.p7ChClipR
    const transferNearCap = sc === "quota-pressure"

    if (sc === "mode-compare") {
      return `
        ${window.renderScenarioStrip(state, { "mode-compare": "个人自带远程桌面 vs 组织受控协助代理对照" })}
        <div class="pane-main"><div class="pad">
          <div class="row-between"><strong class="text-sm">远程桌面与协助 · 个人自带绑定 vs 组织池受控代理</strong><span class="after-chip">ADR-0234 边界隔离</span></div>
          ${window.renderModeCompare(
            [
              ["外部查看器 / RustDesk", "个人本机允许启动自带外部查看器（权限归个人设备边界）"],
              ["sandbox:* 原生入口", "本人本地 owner 设备保留直连能力"],
              ["剪贴板与文件", "可按个人本机习惯启用双向同步"],
              ["协助对象", "仅本人多设备间互控，无跨成员协助隐私风险"],
            ],
            [
              ["外部查看器 / RustDesk", "组织池硬禁用不可持续撤权的外部查看器与 VNC/RDP 旁路映射"],
              ["sandbox:* 原生入口", "禁止枚举、直连与接管；仅 managed-desktop:* 经 Host 代理"],
              [
                "剪贴板与文件",
                "6 项通道默认全关；纯文本 ≤1M 方向确认；/srv/transfer 8/32/256M 硬限",
              ],
              [
                "协助隐私与防抢占",
                "常驻红条 + 编码前单窗裁剪 + 独立协助 Guest + controlEpoch 原子锁",
              ],
            ]
          )}
        </div></div>
      `
    }

    return `
      ${window.renderScenarioStrip(state, {
        normal: "常驻红条 + 编码前单窗口裁剪 + 6 项独立默认关闭通道",
        unconfigured:
          "P4 协助与传输尚未放行：仅本人可观看/操作专属桌面，邀请协助与文件传输入口显式禁用",
        "quota-pressure":
          "跨重连累计传输已达 248 / 256 MiB（重连不可重置），即将触发传输硬阻断（不影响磁盘配额）",
        "offline-revoked":
          "锁屏 / 窗口句柄变化 / 撤权触发即时停流，已清空增量基帧、按键状态与剪贴板缓冲",
        "recovery-edge":
          "拦截成员 B 非法抢占（control_epoch_conflict），原控制者 A 零中断；断线重连后累计传输不归零",
        "mode-compare": "个人自带远程桌面 vs 组织池受控代理对照",
      })}
      <div class="rd-shell">
        <div class="rd-header">
          <div class="row">
            <button class="rd-btn" data-nav-page="6">${ICONS.arrowLeft} 返回云桌面</button>
            <strong style="font-size:13.5px; color:#f8fafc;">${viewMode === "clean-guest" ? "独立协助 Guest · assist_31c" : "专属桌面 · alloc_9f2a"}</strong>
            <span class="badge badge-info mono">epoch #5 · 租约 12s/15s</span>
            <span class="badge badge-success">accountEpoch #7</span>
          </div>
          <div class="row">
            <button class="rd-btn ${viewMode === "wizard" ? "primary" : ""}" data-act="p7-viewmode" data-val="wizard">发起协助向导</button>
            <button class="rd-btn ${viewMode === "crop" ? "primary" : ""}" data-act="p7-viewmode" data-val="crop">单窗口裁剪</button>
            <button class="rd-btn ${viewMode === "clean-guest" ? "primary" : ""}" data-act="p7-viewmode" data-val="clean-guest">独立协助 Guest</button>
            <button class="rd-btn" data-act="p7-sim-preempt">⚡ 模拟非法抢占</button>
            <button class="rd-btn" data-act="p7-sim-lock">🔒 模拟锁屏断流</button>
          </div>
        </div>

        ${
          sc !== "unconfigured"
            ? `
          <div class="rd-privacy-bar">
            <div class="row-wrap">
              <span class="badge badge-destructive">● 协助进行中</span>
              <span><strong>观众（1）：</strong>成员 B（${viewMode === "clean-guest" ? "独立干净 Guest" : "仅投射风控控制台单窗口 · 编码前裁剪"}）</span>
              <span><strong>控制者：</strong>成员 A（本人）</span>
              <span class="mono"><strong>剩余授权：06:15</strong></span>
              <span class="badge badge-outline" style="color:#fecaca; border-color:#991b1b;">录制：首版禁用</span>
            </div>
            <button class="rd-btn danger" data-act="p7-sim-lock">一键撤销协助并断流</button>
          </div>
        `
            : `
          <div style="padding:7px 14px; background:#1e293b; border-bottom:1px solid #475569; color:#cbd5e1; font-size:11.5px;" class="row-between">
            <span><strong>无观察者（P4 协助未开放）</strong> · 当前为本人专属桌面独占视图；协助观看/输入/跨人传输在 P4 验收前关闭。</span>
            <span class="badge badge-outline" style="color:#94a3b8; border-color:#475569;">p4_assistance_disabled</span>
          </div>
        `
        }

        ${
          illegalPreempt
            ? `
          <div style="padding:7px 14px; background:#1e293b; border-bottom:1px solid #38bdf8; color:#bae6fd; font-size:11.5px;" class="row-between">
            <span>✓ <strong>原子抢占防护已生效</strong>：已拒绝成员 B 的越权接管（<code>control_epoch_conflict · 观看票不可升级为控制票</code>），原控制者成员 A 会话零掉线。</span>
            <button class="rd-btn" data-act="p7-sim-preempt">关闭提示</button>
          </div>
        `
            : ""
        }

        <div class="rd-body">
          <div class="rd-stage">
            ${
              lockedCut
                ? `
              <div style="margin:auto; max-width:460px; text-align:center;" class="rd-win">
                <div class="rd-win-bar"><span>会话已即时切断（锁屏 / 窗口变更 / 撤权）</span><span style="color:#4ade80;">✓ 零基帧残留</span></div>
                <div class="rd-win-body" style="padding:18px;">
                  <div style="font-size:13px; color:#f8fafc; font-weight:600; margin-bottom:6px;">服务端编码前已立即停流并清空帧缓存</div>
                  <div style="color:#94a3b8; margin-bottom:12px;">已断开 WS/RFB 通道、清空增量基帧/按键状态/剪贴板内存缓冲、销毁短期票据；需本人重新授权后方可恢复。</div>
                  <button class="rd-btn primary" data-act="p7-sim-lock">重新鉴权并恢复预览</button>
                </div>
              </div>
            `
                : viewMode === "wizard"
                  ? `
              <div style="margin:auto; max-width:560px;" class="rd-win">
                <div class="rd-win-bar"><span style="color:#38bdf8;">发起临时屏幕协助 · 本人可信设备确认向导（§7.3）</span><span>默认无观察者</span></div>
                <div class="rd-win-body" style="padding:14px; display:flex; flex-direction:column; gap:10px; color:#e2e8f0; font-family:var(--font-sans);">
                  <div style="padding:8px 10px; background:#3a280a; border:1px solid #92400e; border-radius:6px; color:#fde68a; font-size:11.5px;">
                    ⚠ 风险告知：屏幕中出现的系统通知、凭据秘密以及接收方已观看的内容<strong>无法技术收回</strong>；接收端本地录屏无法技术保证，请优先使用「单窗口裁剪」或「独立干净协助 Guest」。
                  </div>
                  <div class="grid-2" style="font-size:11.5px;">
                    <div style="padding:8px; border:1px solid #22c55e; border-radius:6px; background:#0f291e;"><strong>① 单窗口只读观看（推荐）</strong><div style="color:#94a3b8; margin-top:3px;">服务端编码前裁剪指定窗口；不可可靠裁剪时拒发整屏。</div></div>
                    <div style="padding:8px; border:1px solid #475569; border-radius:6px; background:#1e293b;"><strong>② 独立干净协助 Guest</strong><div style="color:#94a3b8; margin-top:3px;">剥离个人目录/Cookie/登录态；唯一允许开放协助输入的环境。</div></div>
                  </div>
                  <div class="row-between" style="font-size:11.5px;">
                    <span>接收人：成员 B · 有效期：15 分钟（需收件人确认后生效）</span>
                    <button class="rd-btn primary" data-act="p7-viewmode" data-val="crop">确认并启动单窗口协助</button>
                  </div>
                </div>
              </div>
            `
                  : viewMode === "clean-guest"
                    ? `
              <div class="rd-win" style="max-width:600px; margin:auto; border-color:#22c55e;">
                <div class="rd-win-bar"><span style="color:#4ade80;">✓ 独立干净协助 Guest · assist_31c（唯一允许开放协助输入）</span><span>UID 10001</span></div>
                <div class="rd-win-body">
                  <div>• 仅挂载本次显式授权的只读复现代码快照 <code>risk-engine@a81f4c2</code></div>
                  <div>• 已物理剥离：个人目录、浏览器 Cookie、第三方登录态、SSH 密钥与模型凭据</div>
                  <div>• 协助结束、本人锁屏/离线或 15m 到期自动销毁临时 Guest、路由票据与临时密钥</div>
                </div>
              </div>
            `
                    : `
              <div class="grid-2" style="gap:14px;">
                <div class="rd-win" style="border-color:#22c55e;">
                  <div class="rd-win-bar"><span style="color:#4ade80;">✓ 仅向观众编码此窗口：风控规则测试页</span><span>服务端编码前裁剪</span></div>
                  <div class="rd-win-body">
                    <div>Rule: high_risk_score = 0.75</div>
                    <div style="color:#4ade80;">✓ 回归测试 24/24 通过</div>
                    <div style="color:#94a3b8; margin-top:6px;">窗口句柄变化、锁屏或收窄范围时服务端立即停流并清空基帧缓存。</div>
                  </div>
                </div>
                <div class="rd-win" style="border-style:dashed; border-color:#475569; opacity:0.65;">
                  <div class="rd-win-bar"><span>已屏蔽区域（绝不发给接收端裁剪）</span><span>隐私保护</span></div>
                  <div class="rd-win-body" style="text-align:center; padding:26px 12px; color:#94a3b8;">
                    ${ICONS.lock} 桌面通知、个人浏览器登录态与终端窗口已在服务端编码前物理剥离，观众端零像素可达。
                  </div>
                </div>
              </div>
            `
            }
            <div class="row-between" style="font-size:11px; color:#94a3b8;">
              <span>已禁用 VNC/RDP 旁路剪贴板、盘符、USB、音频与文件映射 · 仅 Host 受控代理</span>
              <span>单控制者 epoch #5</span>
            </div>
          </div>

          <aside class="rd-dock">
            <div class="col-sm">
              <div class="row-between"><strong class="text-xs">逐项协助通道权限（默认全关）</strong><span class="after-chip">独立定权</span></div>
              ${[
                [
                  "屏幕观看（单窗口）",
                  sc !== "unconfigured",
                  "p7-ch-view",
                  sc === "unconfigured" ? "P4 未开放" : "已开 · 仅选定窗口",
                  true,
                ],
                [
                  "键盘鼠标输入",
                  chInput,
                  "p7-ch-input",
                  viewMode === "clean-guest" ? "独立协助 Guest 可开" : "须切到独立协助 Guest",
                  viewMode !== "clean-guest" || sc === "unconfigured",
                ],
                ["文件上传（入站）", chUp, "p7-ch-up", "锁定 /srv/transfer", sc === "unconfigured"],
                ["文件下载（出站）", chDown, "p7-ch-down", "须本人逐次确认", sc === "unconfigured"],
                [
                  "剪贴板写入（纯文本 ≤1M）",
                  chClipW,
                  "p7-ch-cw",
                  "禁自动同步",
                  sc === "unconfigured",
                ],
                [
                  "剪贴板读取（纯文本 ≤1M）",
                  chClipR,
                  "p7-ch-cr",
                  "须方向确认",
                  sc === "unconfigured",
                ],
              ]
                .map(
                  ([name, on, act, hint, dis]) => `
                <div class="box row-between" style="padding:5px 8px;">
                  <div><div class="text-xs font-medium">${name}</div><div class="text-2xs muted">${hint}</div></div>
                  <button class="switch ${on ? "on" : ""}" data-act="${act}" ${dis ? "disabled" : ""}></button>
                </div>
              `
                )
                .join("")}
            </div>
            <div style="height:1px; background:var(--border);"></div>
            <div class="col-sm">
              <strong class="text-xs">受控传输目录与累计硬限（跨重连/代际不可重置）</strong>
              <div class="box-muted mono text-2xs">/srv/transfer/alloc_9f2a（禁越根与符号链接）</div>
              <div class="row-between text-2xs"><span>单文件 / 单连接读写上限</span><span class="mono">8 MiB / 32 MiB</span></div>
              <div class="row-between text-2xs"><span>本桌面跨重连累计（含剪贴板/exec）</span><span class="mono" style="color:${transferNearCap ? "var(--destructive)" : "inherit"};">${transferNearCap ? "248 / 256 MiB (临界)" : "28.5 / 256 MiB"}</span></div>
              <div class="progress"><div class="progress-fill ${transferNearCap ? "danger" : "ok"}" style="width:${transferNearCap ? "97" : "11"}%"></div></div>
              <span class="text-2xs muted">文件与剪贴板走独立授权通道，不再调用 <code>acquire(true)</code> 踢掉控制者。</span>
            </div>
          </aside>
        </div>

        <div class="rd-footer">
          <span>所有协助事件写入追加式审计（仅记元数据摘要，绝不记录屏幕/剪贴板/文件明文）。</span>
          <span>组织池已关闭不可持续撤权的外部查看器</span>
        </div>
      </div>
    `
  },
}

/* ==========================================================================
   PAGE 08 · 组织成员目录、离组 30 天封存与共享工作区 (/me/organization-people & /workspace/shared)
   ========================================================================== */
window.PAGE_RENDERERS[8] = {
  renderBefore(state) {
    const sub = state.p8Sub || "shared" // "people" | "shared"
    const offboardOpen = !!state.p8Offboard

    const bodyHtml =
      sub === "people"
        ? `
      <div class="card col issue-target">
        ${pin("P8-3", "组织成员列表缺离组 30 天封存状态、重入 membershipEpoch 与服务主体联动")}
        <div class="row-between">
          <div><strong class="text-sm">组织成员（Acme 组织 · /me/organization-people）</strong><div class="text-2xs muted">按角色管理组织内的成员和邀请。</div></div>
          <div class="row"><input class="input input-sm" style="width:160px;" placeholder="搜索成员…" /><button class="btn btn-primary btn-xs">邀请成员</button></div>
        </div>
        ${[
          ["A", "成员 A", "组织所有者", "活跃 · 2 台设备", false],
          ["M", "管理员 M", "组织管理员", "活跃 · 1 台设备", false],
          ["B", "成员 B", "组织成员", "活跃 · 1 台设备", false],
          ["D", "外部顾问 D", "访客", "活跃 · 外部账号", true],
        ]
          .map(
            ([init, name, role, st, g]) => `
          <div class="row-between" style="padding:7px 0; border-bottom:1px solid var(--border);">
            <div class="row"><span class="avatar-circle">${init}</span><div><div class="row text-xs font-medium">${name} ${g ? `<span class="badge badge-outline">访客</span>` : ""}</div><div class="text-2xs muted">${st}</div></div></div>
            <div class="row"><select class="select select-sm" style="width:102px;"><option selected>${role}</option></select><button class="btn btn-ghost btn-xs" style="color:var(--destructive);" data-act="p8-toggle-offboard">移出组织</button></div>
          </div>
        `
          )
          .join("")}
        ${
          offboardOpen
            ? `
          <div class="alert alert-destructive" style="flex-direction:column; gap:6px;">
            <strong>将成员 C 移出组织？</strong>
            <div class="text-xs" style="color:var(--foreground);">对方将失去该组织内所有工作区的访问权限，而不只是这一个。</div>
            <div class="row"><button class="btn btn-destructive btn-xs">移出组织</button><button class="btn btn-outline btn-xs" data-act="p8-toggle-offboard">取消</button></div>
          </div>
        `
            : ""
        }
      </div>
    `
        : `
      <div class="alert alert-info"><div><div class="alert-title">共享工作区，此处只读（acme-core · Acme 组织）</div><div class="text-xs">你可以查看访问权限、近期动态、共享事项和共享对话。文件、终端和 Agent 需要本设备上的文件夹。</div></div></div>

      <div class="card col issue-target">
        ${pin("P8-1", "组织管理员仍持有 host.global-surfaces 与 org.policy.manage 宽权")}
        <div class="row-between"><strong class="text-sm">我的权限</strong><span class="badge badge-success">完整访问</span></div>
        <div class="grid-3 text-xs">
          <div><span class="muted">组织角色</span><div class="font-medium">组织管理员</div></div>
          <div><span class="muted">工作区角色</span><div class="font-medium">维护者 · 通过组织管理员身份</div></div>
          <div><span class="muted">最近确认</span><div class="font-medium">4 分钟前</div></div>
        </div>
        <div class="row-wrap">
          <span class="badge badge-secondary">使用主机级终端、文件与插件 (host.global-surfaces)</span>
          <span class="badge badge-secondary">管理组织策略 (org.policy.manage)</span>
          <span class="badge badge-secondary">在沙箱中运行 Agent (execution.request)</span>
          <span class="badge badge-secondary">查看与参与工作区</span>
        </div>
      </div>

      <div class="grid-2" style="align-items:start;">
        <div class="card col issue-target">
          ${pin("P8-2", "访客 Guest 获 execution.request 执行权")}
          <div class="row-between"><strong class="text-sm">工作区成员</strong><span class="text-xs muted">4 人</span></div>
          ${[
            ["A", "成员 A", "组织所有者", "维护者", false],
            ["M", "管理员 M", "组织管理员", "维护者", false],
            ["B", "成员 B", "组织成员", "成员", false],
            ["D", "外部顾问 D", "访客", "成员", true],
          ]
            .map(
              ([init, name, orgR, wsR, isGuest]) => `
            <div class="row-between" style="padding:5px 0; border-bottom:1px solid var(--border);">
              <div class="row"><span class="avatar-circle">${init}</span><div><div class="row text-xs font-medium">${name} ${isGuest ? `<span class="badge badge-outline">访客</span>` : ""}</div><div class="text-2xs muted">${orgR}</div></div></div>
              <div class="row"><select class="select select-sm" style="width:82px;"><option selected>${wsR}</option><option>只读</option></select><button class="btn btn-ghost btn-xs" style="color:var(--destructive);" data-act="p8-toggle-offboard">移出组织</button></div>
            </div>
          `
            )
            .join("")}
        </div>

        <div class="card col issue-target">
          ${pin("P8-1", "严重越权：管理员填 8 字理由即可自批接管并阅读他人对话")}
          <strong class="text-sm">2 个对话没有所有者</strong>
          <p class="text-xs muted" style="margin:0;">这些对话的所有者已离开。接管后你将成为所有者，可以阅读并管理该对话；你填写的原因会记入审计日志。</p>
          <div class="box col-sm">
            <strong class="text-xs">客户故障排查与凭据核对记录</strong>
            <input class="input input-sm" value="管理员例行审计接管查看" />
            <div class="row" style="justify-content:flex-end;"><button class="btn btn-primary btn-xs">接管所有权</button></div>
          </div>
        </div>
      </div>
    `

    return window.renderSettingsShell({
      activeNav: sub === "people" ? "org-people" : "org-workspaces",
      headerTitle:
        sub === "people" ? "组织成员（/me/organization-people）" : "acme-core · 共享工作区",
      headerDesc:
        sub === "people"
          ? "管理 Acme 组织的成员角色、邀请与离组操作。"
          : "与你共享的工作区权限总览、成员列表与无主对话。",
      headerRight: `
        <button class="btn ${sub === "people" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p8-sub" data-val="people">成员目录</button>
        <button class="btn ${sub === "shared" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p8-sub" data-val="shared">共享工作区</button>
      `,
      bodyHtml,
      state,
    })
  },

  renderAfter(state) {
    const sub = state.p8AfterSub || "people" // "people" | "shared" | "quarantine"
    const sc = state.scenario || "normal"

    const bodyHtml =
      sc === "mode-compare"
        ? window.renderModeCompare(
            [
              ["个人模式", "无组织管理员或跨成员角色边界；所有对话与数据均归唯一本人"],
              ["访客共享", "通过一次性离线交付文件或显式只读分享页协作"],
            ],
            [
              [
                "组织管理员权限",
                "彻底收回 host.global-surfaces 与 sessionBreakGlassRead；仅留配额/暂停/回收/成员治理",
              ],
              [
                "离组与重入",
                "立即断流 + 私人卷转入 quarantined 封存 30 天（Q2）+ 重入签发全新 membershipEpoch 空分区",
              ],
              ["访客与外包", "execution.request=false；跨组织强隔离须独立 Host/VM 与专用节点池"],
            ]
          )
        : sub === "quarantine"
          ? `
      <div class="card col">
        <div class="row-between">
          <strong class="text-sm">离组封存与数据处置队列（Q2 · 30 天 quarantined 保留期）</strong>
          <span class="after-chip">管理员不可看 · 不可直接永久删</span>
        </div>
        <div class="box col-sm" style="border-color:var(--warning-border); background:var(--warning-soft);">
          <div class="row-between">
            <div class="row text-xs font-semibold">前成员 C（usr_charlie · pb_charlie_ep4_gen2） <span class="badge badge-warning">quarantined · 剩 24 天</span></div>
            <span class="mono text-2xs">加密卷 1.8 GiB · 独立信封密钥</span>
          </div>
          <div class="fact-grid">
            <div class="fact-row"><span class="fk">Brain / 云桌面状态</span><span class="fv" style="color:var(--success-ink);">已终止 · 票据全失效</span></div>
            <div class="fact-row"><span class="fk">本人受控导出</span><span class="fv">等待本人验证身份发起</span></div>
            <div class="fact-row"><span class="fk">名下服务主体</span><span class="fv" style="color:var(--warning-ink);">svc_alert_bot 已暂停待移交</span></div>
            <div class="fact-row"><span class="fk">历史备份到期</span><span class="fv mono">2027-01-17 (单列未完全清除)</span></div>
          </div>
          <div class="row" style="justify-content:flex-end;">
            <button class="btn btn-outline btn-xs" disabled title="admin_private_content_forbidden">查看/接管私人内容（禁）</button>
            <button class="btn btn-outline btn-xs" disabled title="admin_purge_requires_independent_flow">直接永久清除（禁）</button>
            <button class="btn btn-primary btn-xs" data-nav-page="12">处理名下服务主体移交 →</button>
          </div>
        </div>
        <div class="box-muted text-xs">
          <strong>同主体重新入组规则（§6）</strong>：若成员 C 日后以相同邮箱重新加入 Acme，系统强制签发全新 <code>membershipEpoch #5</code> 空分区，且不会重置本期组织用量额度；旧分区数据仅在独立核验与本人明确批准后按只读恢复流接入，旧清理与旧备份永不影响新代际。
        </div>
      </div>
    `
          : sub === "shared"
            ? `
      <div class="card col">
        <div class="row-between"><strong class="text-sm">权限契约明细（collab-capabilities-v2 · 已收回原宽权）</strong><span class="badge badge-info">管理员：配额 + 暂停/回收 + 成员治理</span></div>
        <div class="grid-2">
          <div class="box col-sm"><span class="text-2xs muted font-semibold">✓ 当前授予的窄化动作</span><div class="row-wrap"><span class="badge badge-success mono">quota.read/write</span><span class="badge badge-info mono">compute.pause/reclaim</span><span class="badge badge-secondary">workspace.read/write</span><span class="badge badge-secondary">org.members.manage</span></div></div>
          <div class="box col-sm"><span class="text-2xs muted font-semibold">× 已从日常角色彻底收回的高危动作</span><div class="row-wrap"><span class="badge badge-destructive badge-strike mono">host.global-surfaces</span><span class="badge badge-destructive badge-strike mono">org.policy.manage (混绑)</span><span class="badge badge-destructive badge-strike mono">sessionBreakGlassRead</span><span class="badge badge-destructive badge-strike mono">guest.execution.request</span></div></div>
        </div>
      </div>
      <div class="grid-2">
        <div class="card col-sm">
          <div class="row-between"><strong class="text-sm">离组资产处置（已移除管理员 8 字自批接管）</strong><span class="badge badge-success">零隐式后门</span></div>
          <div class="box-muted text-xs"><strong>私人对话 / 协助投影</strong>：所有者离组自动封存，禁止通过房间角色、break-glass 或归档导入读取原文。</div>
          <div class="box-muted text-xs"><strong>已发布共享项目副本</strong>：维持原项目受众上限，按项目策略归档，绝不回溯私人上下文。</div>
        </div>
        <div class="card col-sm">
          <div class="row-between"><strong class="text-sm">访客 / 外包隔离边界（外部顾问 D）</strong><span class="badge badge-warning">仅受控交付</span></div>
          <div class="text-xs muted"><code>execution.request = false</code> · 严禁在组织共享 Host 上发起沙箱任务或领取云桌面；跨组织强隔离须分配独立 Host/VM、独立 daemon、独立密钥与专用节点池。</div>
        </div>
      </div>
    `
            : `
      <div class="card col">
        <div class="row-between">
          <strong class="text-sm">组织成员目录与离组全链路影响预览</strong>
          <div class="row"><span class="badge badge-success mono">standing rev #482</span><button class="btn btn-outline btn-xs" data-act="p8-after-sub" data-val="quarantine">查看封存队列 (1) →</button></div>
        </div>
        <div class="grid-2" style="align-items:start;">
          <div class="box col-sm">
            <strong class="text-xs">在组与访客成员（4 人）</strong>
            ${[
              ["A", "成员 A", "组织所有者（≠ 私人内容所有者）", "badge-secondary"],
              ["M", "管理员 M", "配额 / 暂停 / 回收 / 成员治理", "badge-info"],
              ["B", "成员 B", "组织成员 · 私人分区 gen #2", "badge-success"],
              ["D", "外部顾问 D", "访客 · execution.request=false", "badge-warning"],
            ]
              .map(
                ([i, n, d, c]) =>
                  `<div class="row-between" style="padding:4px 0; border-bottom:1px solid var(--border);"><div class="row"><span class="avatar-circle">${i}</span><div><div class="text-xs font-medium">${n}</div><div class="text-2xs muted">${d}</div></div></div><span class="badge ${c}">已核验</span></div>`
              )
              .join("")}
          </div>
          <div class="box col-sm" style="border-color:var(--warning-border); background:var(--warning-soft);">
            <div class="row-between"><strong class="text-xs">移出组织联动影响预览（成员 C）</strong><span class="after-chip">Q2 30 天</span></div>
            <div class="text-xs">① 即时撤权并终止 1 个 Brain + 1 台云桌面，失效全部票据与设备授权。</div>
            <div class="text-xs">② 1.8 GiB 私人加密卷转入 <code>quarantined</code> 封存 30 天（管理员不可读、不可直接删）。</div>
            <div class="text-xs">③ 名下 <code>svc_alert_bot</code> 自动暂停，须按服务主体流重新指派责任人并复批。</div>
            <div class="text-xs">④ 日后重入签全新 <code>membershipEpoch</code> 空分区，绝不按邮箱自动接续旧数据。</div>
            <div class="row" style="justify-content:flex-end; margin-top:4px;"><button class="btn btn-destructive btn-xs">确认离组并封存</button></div>
          </div>
        </div>
      </div>
    `

    return window.renderSettingsShell({
      activeNav: sub === "shared" ? "org-workspaces" : "org-people",
      headerTitle: "组织成员、离组封存与共享工作区边界",
      headerBadges: `<span class="after-chip">§3.2 收回宽权 · Q2 30天封存 · 零后门</span>`,
      headerDesc: "组织角色是上限，工作区写权不推导运行权；私人数据默认零隐式管理员读取路径。",
      headerRight: `
        <button class="btn ${sub === "people" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p8-after-sub" data-val="people">成员与离组预览</button>
        <button class="btn ${sub === "quarantine" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p8-after-sub" data-val="quarantine">离组封存队列 (1)</button>
        <button class="btn ${sub === "shared" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p8-after-sub" data-val="shared">共享工作区契约</button>
      `,
      bodyHtml,
      state,
      scenarioMsgs: {
        normal: "成员目录 + Q2 30 天封存队列 + 权限收回契约",
        unconfigured: "新组织未拍板 Q2 保留期前默认保守保留（禁止管理员直接物理清除）",
        "quota-pressure": "封存加密卷仍计入组织总存储账本直至真实物理清除并保留脱敏回执",
        "offline-revoked":
          "成员移除写入 collab 权威事务后立即广播 standing 升版，所有 Host 30s 内硬截止",
        "recovery-edge": "同邮箱成员重入强制签全新 membershipEpoch，旧清理与旧备份不触碰新代际",
        "mode-compare": "个人单人模式 vs 组织多租户成员治理边界对照",
      },
    })
  },
}

/* ==========================================================================
   PAGE 09 · 服务器 6 步部署向导、应急熔断、远程会话与账户切换 (/servers · /remote-sessions · AccountDialog)
   ========================================================================== */
window.PAGE_RENDERERS[9] = {
  renderBefore(state) {
    const sub = state.p9Sub || "servers"
    return `
      <div class="fph">
        <div class="fph-row1">
          <div class="fph-left">
            <div class="fph-icon">${ICONS.cloud}</div>
            <div>
              <h1 class="fph-title">${sub === "servers" ? "服务器" : sub === "sessions" ? "远程会话" : "本地账户与运行目标"}</h1>
              <p class="fph-desc">${sub === "servers" ? "在一个云中立工作区中部署、观测、备份、恢复并保护 Compose 或 Kubernetes 目标。" : sub === "sessions" ? "查看与控制已配对 Host 上正在进行的会话。" : "创建、重命名和移除此设备上的本地账户，并选择浏览器运行目标。"}</p>
            </div>
          </div>
          <div class="fph-right">
            <button class="btn ${sub === "servers" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p9-sub" data-val="servers">/servers</button>
            <button class="btn ${sub === "sessions" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p9-sub" data-val="sessions">/remote-sessions</button>
            <button class="btn ${sub === "account" ? "btn-secondary" : "btn-ghost"} btn-xs" data-act="p9-sub" data-val="account">AccountManageDialog</button>
            ${sub === "servers" ? `<button class="btn btn-primary btn-sm">部署目标</button>` : ""}
          </div>
        </div>
      </div>

      ${
        sub === "sessions"
          ? `
        <div class="split">
          <aside class="pane-left issue-target xray-pad" style="width:290px;">
            ${pin("P9-3", "直扫全库未过滤 orgId/代际 · 无绑定误标当前 Host", "pin-inside-left")}
            <div style="padding:8px; border-bottom:1px solid var(--border);"><input class="input input-sm input-soft" placeholder="搜索会话、主机、Agent 或仓库" /></div>
            <div class="pane-scroll">
              <button class="list-row active"><div class="col-sm"><span class="text-xs font-medium">订单风控规则阈值排查</span><span class="text-2xs muted">org-host-bj-01 · Claude Code · 运行中</span></div></button>
              <button class="list-row"><div class="col-sm"><span class="text-xs font-medium">未命名本地草稿</span><span class="text-2xs muted">org-host-bj-01 · 未知</span></div></button>
            </div>
          </aside>
          <div class="pane-main"><div class="pad">
            <div class="row-between"><div class="row"><strong>实时会话</strong><span class="badge badge-info">流式输出中</span><span class="badge badge-warning">仅观察——此设备未开启远程控制</span></div></div>
            <div class="card col issue-target">
              ${pin("P9-3", "仅观察模式仅禁输入，仍完整暴露会话原文、改动与测试日志")}
              <div class="box-muted mono text-xs">[Tool Output] cat .env.staging → DB_URL=postgres://…<br/>[Diff] rules/threshold.yaml: -0.92 +0.75</div>
            </div>
          </div></div>
        </div>
      `
          : sub === "account"
            ? `
        <div class="dialog-stage"><div class="dialog-frame">
          <div class="modal-head"><div><strong class="text-sm">本地账户</strong><div class="text-2xs muted">创建、重命名和移除此设备上的本地账户。</div></div></div>
          <div class="split" style="min-height:320px;">
            <div class="pane-left" style="width:210px;">
              <div style="padding:8px;"><input class="input input-sm input-soft" placeholder="搜索账户" /></div>
              <div class="pane-scroll">
                <button class="list-row active"><span class="avatar-circle">A</span><div class="col-sm"><span class="text-xs font-medium">成员 A</span><span class="badge badge-success">当前</span></div></button>
                <button class="list-row"><span class="avatar-circle">P</span><div class="col-sm"><span class="text-xs font-medium">Personal</span><span class="badge badge-muted">已锁定</span></div></button>
              </div>
            </div>
            <div class="pane-main"><div class="pad">
              <div class="row-between issue-target" style="padding:4px;">
                ${pin("P9-2", "switchAccount 绕过串行锁 · lock() 不清快照/单例/远程流")}
                <div class="row"><span class="avatar-circle">P</span><div><strong class="text-sm">Personal</strong><div class="text-2xs muted">已锁定</div></div></div>
                <button class="btn btn-primary btn-xs">切换到此账户</button>
              </div>
              <div class="box col-sm issue-target">
                ${pin("P9-2", "运行目标菜单仅 Web 可见 · 切 Host 不查活跃负载")}
                <span class="text-2xs muted font-semibold">运行目标</span>
                <div class="row-between text-xs"><span>此浏览器</span><span class="muted">standalone</span></div>
                <div class="row-between text-xs"><span>org-host-bj-01</span><span class="badge badge-success">当前 ✓</span></div>
                <div class="row-between text-xs"><span>org-host-sh-02</span><button class="btn btn-ghost btn-xs">切换</button></div>
              </div>
            </div></div>
          </div>
        </div></div>
      `
            : `
        <div class="split">
          <div class="pane-main"><div class="pad">
            <div class="grid-4">
              <div class="card"><div class="text-2xs muted">部署目标</div><div style="font-size:20px; font-weight:600;">2</div></div>
              <div class="card"><div class="text-2xs muted">健康</div><div style="font-size:20px; font-weight:600; color:var(--success-ink);">2</div></div>
              <div class="card"><div class="text-2xs muted">已认证</div><div style="font-size:20px; font-weight:600;">1</div></div>
              <div class="card"><div class="text-2xs muted">进行中的操作</div><div style="font-size:20px; font-weight:600;">0</div></div>
            </div>
            <div class="col-sm">
              <div class="box row-between"><div class="row"><span class="dot dot-green"></span><div><strong class="text-xs">org-host-bj-01</strong><div class="text-2xs muted mono">Docker Compose · project: cognia · rel_9a3f</div></div></div><div class="row"><span class="badge badge-success">已通过生产认证</span><button class="btn btn-outline btn-xs">回滚</button></div></div>
              <div class="box row-between"><div class="row"><span class="dot dot-green"></span><div><strong class="text-xs">org-host-sh-02</strong><div class="text-2xs muted mono">Kubernetes · ns: cognia-prod · rel_9a3f</div></div></div><div class="row"><span class="badge badge-warning">未通过认证</span><button class="btn btn-outline btn-xs">创建备份</button></div></div>
            </div>
            <div class="card col issue-target">
              ${pin("P9-1", "F01/F02/F03/F04/F13: 缺部署模式、7 项配额变量、独占卷、Socket 与双 Namespace")}
              <div class="row-between"><strong class="text-sm">部署向导（6 步）</strong><div class="row-wrap"><span class="badge badge-default">1 目标</span><span class="badge badge-secondary">2 身份</span><span class="badge badge-secondary">3 存储</span><span class="badge badge-secondary">4 平台</span><span class="badge badge-secondary">5 镜像</span><span class="badge badge-secondary">6 复核</span></div></div>
              <div class="grid-3">
                <div class="field"><label>OIDC Issuer</label><input class="input input-sm mono" value="https://idp.acme.com" /></div>
                <div class="field"><label>Compose 项目名</label><input class="input input-sm mono" value="cognia" /></div>
                <div class="field"><label>Kubernetes Namespace</label><input class="input input-sm mono" value="cognia-prod" /></div>
              </div>
            </div>
          </div></div>
          <aside class="pane-right">
            <div style="padding:10px 12px; border-bottom:1px solid var(--border);"><strong class="text-xs">操作队列（OperationsRail）</strong></div>
            <div class="pane-scroll">
              <div class="box col-sm"><div class="row-between text-xs font-medium"><span>deploy · bj-01</span><span class="badge badge-success">成功</span></div><span class="text-2xs muted">2 小时前 · rel_9a3f</span></div>
              <div class="box col-sm"><div class="row-between text-xs font-medium"><span>backup · bj-01</span><span class="badge badge-success">成功</span></div><span class="text-2xs muted">昨天 03:00</span></div>
            </div>
          </aside>
        </div>
      `
      }
    `
  },

  renderAfter(state) {
    const sub = state.p9AfterSub || "servers" // "servers" | "killswitch" | "sessions" | "account"
    const sc = state.scenario || "normal"
    const switched = !!state.p9Switched || sc === "recovery-edge"

    return `
      ${window.renderScenarioStrip(state, {
        normal: "F01–F04/F13 三方核对 + 应急能力熔断 + 5 步原子账户切换",
        unconfigured:
          "缺 OIDC/单组织凭据/7 项变量或模式与存量数据标记不符时直接拒绝启动（绝不回落 single-user）",
        "quota-pressure":
          "物理池总量校验拒绝将 server 容器 4c/8G 误算成整机 daemon 容量；K8s 检查节点 PID/PVC 配额",
        "offline-revoked":
          "支持 P0 一键熔断数据/模型/执行/桌面/协助六道独立能力开关，同时保留安全清理与审计通道",
        "recovery-edge":
          "存量迁移 dry-run 分拣冲突卷（绝不按目录名认领）；自动回滚硬拦截降级到 v0.18.x 旧镜像",
        "mode-compare": "个人单实例迁移保留原名 vs 组织多租户强独占锁与双 Namespace 部署对照",
      })}
      <div class="fph">
        <div class="fph-row1">
          <div class="fph-left">
            <div class="fph-icon">${ICONS.cloud}</div>
            <div>
              <h1 class="fph-title">可判定部署门禁 · 应急熔断 · 统一切换屏障 <span class="after-chip">G1 + §6 + §8.3</span></h1>
              <p class="fph-desc">渲染/启动/运行三方核对，错误组合零放行；六道分档灰度开关与全端原子账户切换清理屏障。</p>
            </div>
          </div>
          <div class="fph-right">
            <button class="btn ${sub === "servers" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p9-after-sub" data-val="servers">三方校验矩阵</button>
            <button class="btn ${sub === "killswitch" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p9-after-sub" data-val="killswitch">P0–P4 灰度与迁移</button>
            <button class="btn ${sub === "sessions" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p9-after-sub" data-val="sessions">远程会话投影</button>
            <button class="btn ${sub === "account" ? "btn-primary" : "btn-outline"} btn-xs" data-act="p9-after-sub" data-val="account">账户切换屏障</button>
          </div>
        </div>
      </div>

      ${
        sub === "account"
          ? `
        <div class="dialog-stage"><div class="dialog-frame">
          <div class="modal-head">
            <div><strong class="text-sm">全端统一账户 / Host 切换清理屏障（Web · Tauri · Mobile · CLI）</strong><div class="text-2xs muted">切换前预警活跃负载，串行清理本地状态并递增 accountEpoch</div></div>
            <button class="btn btn-primary btn-xs" data-act="p9-sim-switch">${switched ? "重置演示" : "⚡ 模拟切换到 Personal"}</button>
          </div>
          <div class="modal-body col">
            <div class="alert alert-warning" style="padding:8px 10px;"><div><div class="alert-title">切换前活跃工作负载提醒</div><div class="text-xs">将立即断开 <strong>1 个专属云桌面流（alloc_9f2a）</strong>与 <strong>2 个实时订阅</strong>；已获准的后台运行将继续在原 Host 独立执行。</div></div></div>
            ${[
              ["① 串行锁入队（trackUnlock）", "阻断并发切换与重入竞态"],
              ["② 中止在途请求 & 断开 WS/RFB 远程流", "毫秒级清空帧缓冲、剪贴板缓冲与短期租约"],
              [
                "③ 关闭本地 Dexie / sqlite-vec 向量库 & 辅助窗口",
                "按 账户+Host+成员+代际 隔离本地缓存域",
              ],
              [
                "④ 重置 RuntimeSnapshot 与模块单例（含 refreshFailed）",
                "杜绝旧 Host 个人 Agent 清单污染新身份",
              ],
              ["⑤ 递增 accountEpoch (#7 → #8)", "所有迟到网络回调按旧 epoch 直接丢弃"],
            ]
              .map(
                ([t, d]) =>
                  `<div class="box row-between" style="${switched ? "border-color:var(--success-border); background:var(--success-soft);" : ""}"><div><strong class="text-xs">${t}</strong><div class="text-2xs muted">${d}</div></div><span class="badge ${switched ? "badge-success" : "badge-muted"}">${switched ? "✓ 已完成" : "待执行"}</span></div>`
              )
              .join("")}
          </div>
        </div></div>
      `
          : sub === "killswitch"
            ? `
        <div class="pane-main"><div class="pad">
          <div class="grid-2">
            <div class="card col-sm">
              <div class="row-between"><strong class="text-sm">分档能力灰度与 P0 应急熔断开关（§8.3 / §10）</strong><span class="badge badge-warning">逐项独立可关</span></div>
              ${[
                ["P1 · 组织数据与私密存储", true, "W1–W4 已过"],
                ["P1 · 受控无工具模型对话", true, "PII 门禁已验"],
                ["P2 · 成员私人任务执行", sc !== "unconfigured", "需 W5 runsc 证明"],
                ["P3 · 成员专属云电脑", false, "待供应商冻结/账单验收"],
                ["P4 · 屏幕协助与只读观看", false, "待单窗裁剪/断流验收"],
                ["P4 · 定向文件与剪贴板传输", false, "待 8/32/256M 实测"],
              ]
                .map(
                  ([name, on, note]) =>
                    `<div class="box row-between" style="padding:6px 10px;"><div><div class="text-xs font-medium">${name}</div><div class="text-2xs muted">${note}</div></div><button class="switch ${on ? "on" : ""}"></button></div>`
                )
                .join("")}
            </div>
            <div class="col">
              <div class="card col-sm">
                <div class="row-between"><strong class="text-sm">存量数据迁移 Dry-Run 分拣清单（§8.3）</strong><span class="after-chip">禁按目录名认领</span></div>
                <div class="fact-row"><span class="fk">已核实 owner 对象</span><span class="fv mono" style="color:var(--success-ink);">1,482 项 (14.2 GiB) → 可分卷复制</span></div>
                <div class="fact-row"><span class="fk">归属不明 / 混用卷</span><span class="fv mono" style="color:var(--warning-ink);">2 卷 → 保留原件隔离，人工核验</span></div>
                <div class="fact-row"><span class="fk">旧版运行中云桌面</span><span class="fv">本人确认保存/核销/销毁后重领，禁原地改 owner</span></div>
              </div>
              <div class="alert alert-info"><div><div class="alert-title">自动回滚最低隔离版本地板（≥ v0.20.0）</div><div class="text-xs">已拦截回退至 v0.18.4（不认识当前数据代际、独占卷锁与新授权策略）；故障时停写并等待前向修复或隔离恢复。</div></div></div>
            </div>
          </div>
        </div></div>
      `
            : sub === "sessions"
              ? `
        <div class="pane-main"><div class="pad">
          <div class="card col">
            <div class="row-between"><strong class="text-sm">/remote-sessions · 分区索引与 ADR-0241 安全事件投影</strong><span class="after-chip">orgId + subjectId + dataGeneration 隔离</span></div>
            <div class="grid-2">
              <div class="box col-sm"><strong class="text-xs">仅观察模式 · 阶段进度（可见）</strong><div class="text-xs">✓ 步骤 1：读取固定提交只读快照 · 完成</div><div class="text-xs">✓ 步骤 2：执行回归测试（24/24 通过）· 完成</div></div>
              <div class="box col-sm" style="border-style:dashed;"><strong class="text-xs">${ICONS.lock} 敏感内容已默认脱敏（须所有者另行短时授权）</strong><div class="text-2xs muted">工具原文 stdout、完整代码 diff、.env 与原始附件均不随房间/观察者流下发。</div></div>
            </div>
          </div>
        </div></div>
      `
              : `
        <div class="split">
          <div class="pane-main"><div class="pad">
            <div class="card col">
              <div class="row-between"><strong class="text-sm">部署前 &amp; 运行时三方核对矩阵（渲染 · 分配器 · 内核实测）</strong><span class="after-chip">F01–F04 · F13</span></div>
              <table class="data-table">
                <thead><tr><th>核对项</th><th>配置值 / 强制要求</th><th>三方探针结果</th></tr></thead>
                <tbody>
                  <tr><td><strong>F01 模式与执行档</strong></td><td class="mono text-2xs">multi-tenant · 初始 COGNIA_EXECUTION=disabled（禁缺省回落 single-user）</td><td><span class="badge ${sc === "unconfigured" ? "badge-destructive" : "badge-success"}">${sc === "unconfigured" ? "缺模式拒启 ×" : "一致 ✓"}</span></td></tr>
                  <tr><td><strong>F02 物理卷独占锁</strong></td><td class="mono text-2xs">COGNIA_INSTANCE=acme-bj01 · 不可变随机所有权锁 + Host 公钥绑定</td><td><span class="badge badge-success">独占 ✓</span></td></tr>
                  <tr><td><strong>F03 Docker 代理隔离</strong></td><td class="mono text-2xs">移除共享网 TCP，仅控制面受限 UID Unix Socket + CPU/RAM/PID 限流</td><td><span class="badge badge-success">实测 ✓</span></td></tr>
                  <tr><td><strong>F04 7 项配额变量</strong></td><td class="mono text-2xs">WORKSPACE_ROOTS_DIR · BRAINS_MAX=8 · WORKSPACE_MAX=5G · 4 项沙箱硬限</td><td><span class="badge badge-success">7/7 生效 ✓</span></td></tr>
                  <tr><td><strong>F13 K8s 双 Namespace</strong></td><td class="mono text-2xs">cognia-ctrl ⊥ cognia-exec · 默认拒绝 NetworkPolicy · 禁读控制 Secret</td><td><span class="badge badge-success">实测 ✓</span></td></tr>
                </tbody>
              </table>
            </div>
            <div class="alert alert-info"><div><div class="alert-title">自动回滚最低隔离版本地板（v0.20.0+）与旧端特征谈判</div><div class="text-xs">拒绝降级到旧镜像；通过 <code>host_feature_manifest</code> 逐能力谈判，旧端缺字段时直接拒绝组织新能力、绝不降级重试旧管理接口。</div></div></div>
          </div></div>
          <aside class="pane-right">
            <div style="padding:10px 12px; border-bottom:1px solid var(--border);"><strong class="text-xs">平台运维操作队列</strong></div>
            <div class="pane-scroll">
              <div class="box col-sm"><div class="row-between text-xs font-medium"><span>probe-7vars · bj-01</span><span class="badge badge-success">7/7 ✓</span></div><span class="text-2xs muted">刚刚 · 三方一致</span></div>
              <div class="box col-sm"><div class="row-between text-xs font-medium"><span>rollback-guard</span><span class="badge badge-warning">已拦截降级</span></div><span class="text-2xs muted">目标 v0.18.4 &lt; 地板 v0.20.0</span></div>
              <div class="box col-sm"><div class="row-between text-xs font-medium"><span>migration-dryrun</span><span class="badge badge-info">2 卷隔离</span></div><span class="text-2xs muted">1,482 项核实归属</span></div>
            </div>
          </aside>
        </div>
      `
      }
    `
  },
}
