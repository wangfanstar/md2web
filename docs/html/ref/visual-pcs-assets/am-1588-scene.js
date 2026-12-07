/* IEEE Std 802.3cx-2023 — Alignment Marker (AM) / Idle / DDMP Impact on
 * IEEE 1588 PTP Timestamping Accuracy interactive 3D visualization.
 * Reuses visual-pcs-assets/three.min.js and OrbitControls.js.
 */
(function (root) {
  'use strict';

  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  // IEEE Std 802.3cx-2023 Table 90A-1 authoritative values (per TX or RX port, ns)
  const RATES = {
    '10G':  { label: '10GBASE-R',  gbps: 10,  bitNs: 0.1,    ddmpNs: 0.80, idleNs: 3.20, amNs: 0.00,  amBits: 0,    laneNs: null, amDesc: '无 AM（仅 64B/66B Idle 速率适配）', lanes: 1,  hasAm: false },
    '25G':  { label: '25GBASE-R',  gbps: 25,  bitNs: 0.04,   ddmpNs: 0.32, idleNs: 1.28, amNs: 10.24, amBits: 256,  laneNs: null, amDesc: 'RS-FEC 4×64b AM（256 bit）', lanes: 1,  hasAm: true },
    '40G':  { label: '40GBASE-R',  gbps: 40,  bitNs: 0.025,  ddmpNs: 0.20, idleNs: 1.60, amNs: 6.40,  amBits: 256,  laneNs: 4.80, amDesc: '4 PCS Lane × 64b AM（256 bit）', lanes: 4,  hasAm: true },
    '50G':  { label: '50GBASE-R',  gbps: 50,  bitNs: 0.02,   ddmpNs: 0.16, idleNs: 1.28, amNs: 5.12,  amBits: 256,  laneNs: 3.84, amDesc: '256b AM 组（Clause 133/134）', lanes: 4,  hasAm: true },
    '100G': { label: '100GBASE-R', gbps: 100, bitNs: 0.01,   ddmpNs: 0.08, idleNs: 0.64, amNs: 12.80, amBits: 1280, laneNs: 12.16,amDesc: '20 PCS Lane × 64b AM（1280 bit）', lanes: 20, hasAm: true },
    '200G': { label: '200GBASE-R', gbps: 200, bitNs: 0.005,  ddmpNs: 0.04, idleNs: 0.32, amNs: 2.56,  amBits: 512,  laneNs: null, amDesc: '8 PCS Lane · 512b AM 组（RS-FEC）', lanes: 8,  hasAm: true },
    '400G': { label: '400GBASE-R', gbps: 400, bitNs: 0.0025, ddmpNs: 0.02, idleNs: 0.16, amNs: 2.56,  amBits: 1024, laneNs: null, amDesc: '16 PCS Lane · 1024b AM 组（RS-FEC）', lanes: 16, hasAm: true }
  };

  // Scenarios grounded in IEEE Std 802.3cx-2023 Clause 90.7.1, 90.7.2 & Annex 90A.3–90A.7
  const SCENARIOS = {
    'tx-am-before': {
      title: '场景 1 · TX 端在 DDMP 之前插入 AM（典型误差）',
      clause: 'Clause 90.7.2 & Annex 90A.5.1',
      short: 'AM 插在 DDMP 之前 → 实际发射延后 +Δt',
      summary: 'PTP 报文在 xMII 处打戳 T1 后，TX PCS 在 DDMP 前方插入对齐标记（AM）。DDMP 到达 MDI 物理输出面被推迟 N_AM 个比特时间（PDPDD > 0）；若不采用 802.3cx TX_NUM_BIT_CHANGE 动态补偿，静态寄存器 PDD1 无法感知该瞬时增量，直接产生表 90A-1 的时间戳误差。',
      amPos: 'before',
      side: 'tx',
      kind: 'am-insert'
    },
    'tx-am-idle': {
      title: '场景 2 · TX 端 AM 替换前方空闲 Idle（零误差）',
      clause: 'Clause 90.7.2 & Annex 90A.5',
      short: 'AM 替换原有 Idle 槽位 → 总比特不变（0 ns）',
      summary: 'PCS 在插入 AM 前已通过删除等量 IPG 空闲（Idle）腾出带宽。AM 直接占据原本空闲槽位，DDMP 前方的总比特数变化量为 0（PDPDD = 0），实际与理想 DDMP 同步穿过 MDI 参考面，不产生时间误差。',
      amPos: 'replace-idle',
      side: 'tx',
      kind: 'am-replace'
    },
    'tx-am-after': {
      title: '场景 3 · TX 端 AM 插在 DDMP 之后（帧内后部，零误差）',
      clause: 'Clause 90.7.2 & Annex 90A.5',
      short: 'AM 落于 DDMP 之后 → 仅推迟帧尾，打戳无误差',
      summary: 'AM 周期点恰好落在本帧 DDMP 已经通过之后（如帧载荷中段）。虽然 AM 推迟了该帧后续数据与下一帧的到达时间，但本帧的 DDMP 已提前经过参考面，故本帧 1588 时间戳无偏移（PDPDD = 0）。',
      amPos: 'after',
      side: 'tx',
      kind: 'am-after'
    },
    'tx-idle-del': {
      title: '场景 4 · TX 端 Idle 速率适配删除（负向提前偏移）',
      clause: 'Clause 90.5.3 & Annex 90A.5.1',
      short: 'DDMP 前删除 Idle → 实际发射提前 −Δt（PDPDD < 0）',
      summary: 'TX PCS 在 DDMP 前方删除空闲块（Idle）进行速率适配或提前腾出 AM 空间，导致 DDMP 提前到达 MDI（PDPDD 为负值）。802.3cx 通过带符号 16 位二进制补码 TX_NUM_BIT_CHANGE<15:0> 上报负偏移。',
      amPos: 'idle-del',
      side: 'tx',
      kind: 'idle-delete'
    },
    'rx-am-remove': {
      title: '场景 5 · RX 端移除 DDMP 前方 AM（接收侧动态缩短）',
      clause: 'Clause 90.5.4 & Annex 90A.5.2',
      short: 'RX PCS 移除前方 AM → 到达 RX xMII 提前 −Δt',
      summary: '报文到达 RX MDI 后，若 RX PCS 在 DDMP 之前移除了对齐标记（AM），DDMP 到达 RX xMII 的接收路径延迟瞬时缩短（PDPDD_rx < 0）。按 90A.5.2 需由 RX_NUM_BIT_CHANGE 上报负值：T_MDI_rx = T2 − (PDD2 + PDPDD_rx × bit_time)。',
      amPos: 'rx-remove',
      side: 'rx',
      kind: 'rx-am-remove'
    },
    'ddmp-mismatch': {
      title: '场景 6 · DDMP 选取不一致（SFD vs 首符号 + AM 隔开）',
      clause: 'Clause 90.4.2, 90.7 Note 1 & Annex 90A.3',
      short: '两端 DDMP 定义不同 → 至少 1 字节误差，AM 插入其间时叠加',
      summary: '802.3cx 允许 DDMP 选为 SFD 起始或 SFD 后首个符号（推荐后者，与 IEEE 1588/802.1AS 一致）。若两端配置不一致，至少引入 1 字节误差；若无动态补偿且 AM 恰巧插入在 SFD 与首字节之间，误差将进一步叠加整组 AM 时延！',
      amPos: 'between-ddmp',
      side: 'tx',
      kind: 'ddmp-mismatch'
    },
    'lane-mirror': {
      title: '场景 7 · 对比：多 Lane/FEC 镜像守恒 vs AM 非守恒',
      clause: 'Clause 90.7.1, Annex 90A.4 & 90A.7',
      short: 'Lane 分发/合并 TX+RX 之和恒定，而 AM 插入/移除不守恒',
      summary: '依据 Annex 90A.4 与 90A.7，TX 多 Lane 分发与 RX 多 Lane 合并的固有延迟变化互为镜像，TX+RX 总和恒为常数，可通过静态寄存器（TX 报最大、RX 报最小）精确建模；唯独 AM/CWM/Idle 插入删除在两端不守恒，必须依赖动态 PDPDD 信号实时补偿。',
      amPos: 'lane-mirror',
      side: 'both',
      kind: 'lane-mirror'
    }
  };

  const COLORS = {
    ideal: 0x169c78,
    actual: 0x2f80c8,
    ddmp: 0x9333ea,
    sfd: 0xc084fc,
    am: 0xf97316,
    idle: 0x64748b,
    data: 0x3b82f6,
    err: 0xd9383a,
    negErr: 0x0ea5e9,
    comp: 0x22c55e,
    planeXmii: 0x06b6d4,
    planeMdi: 0xeab308,
    lane: [0x2f9fd8, 0x169c78, 0xe2a41f, 0xd4542a]
  };

  // Horizontal coordinates of the 3D pipeline (left → right = time & physical flow)
  const X_GRS = -14.8;
  const X_TX_XMII = -11.4;
  const X_TX_PCS = -5.6;
  const X_AM_INJ = -5.6;
  const X_TX_MDI = 0.2;
  const X_RX_MDI = 4.6;
  const X_RX_PCS = 9.6;
  const X_RX_XMII = 14.2;

  const Z_IDEAL = -3.35;  // Rear track: Ideal reference stream (no AM/Idle perturbation)
  const Z_ACTUAL = 3.35;  // Front track: Actual physical stream with AM/Idle/Lane action

  function toHex16(signedVal) {
    const u = ((Math.round(signedVal) & 0xffff) + 0x10000) & 0xffff;
    return '0x' + u.toString(16).toUpperCase().padStart(4, '0');
  }

  function computeMetrics(cfg) {
    const rate = RATES[cfg.rate] || RATES['200G'];
    const sc = SCENARIOS[cfg.scenario] || SCENARIOS['tx-am-before'];
    const comp = Boolean(cfg.compensate);
    const ddmpMode = cfg.ddmp || 'FIRST_SYMBOL';

    const T1 = 1000.000;   // Base TX xMII capture timestamp (ns)
    const PDD1 = 120.000;  // Static TX PHY path data delay register mean (ns)
    const LINK = 50.000;   // Fiber/copper medium propagation delay (ns)
    const PDD2 = 135.000;  // Static RX PHY path data delay register mean (ns)

    let pdpddTxBits = 0;
    let pdpddRxBits = 0;
    let extraStaticErrNs = 0;

    if (sc.kind === 'am-insert') {
      pdpddTxBits = rate.hasAm ? rate.amBits : Math.round(rate.idleNs / rate.bitNs);
    } else if (sc.kind === 'idle-delete') {
      pdpddTxBits = -Math.round(rate.idleNs / rate.bitNs);
    } else if (sc.kind === 'rx-am-remove') {
      pdpddRxBits = -(rate.hasAm ? rate.amBits : Math.round(rate.idleNs / rate.bitNs));
    } else if (sc.kind === 'ddmp-mismatch') {
      extraStaticErrNs = rate.ddmpNs; // 1 octet between SFD and FIRST_SYMBOL
      if (!comp && rate.hasAm) pdpddTxBits = rate.amBits;
    } else if (sc.kind === 'lane-mirror') {
      // Lane distribution adds +delta on TX and -delta on RX -> sum is constant!
      // When comparing against AM, AM adds uncompensated TX delta unless 802.3cx is on.
      pdpddTxBits = rate.hasAm ? rate.amBits : 0;
    }

    const txDeltaNs = pdpddTxBits * rate.bitNs;
    const rxDeltaNs = pdpddRxBits * rate.bitNs;

    // Physical ground-truth MDI times
    const actualTxMdi = T1 + PDD1 + txDeltaNs;
    const actualRxMdi = actualTxMdi + LINK;
    const actualT2 = actualRxMdi + PDD2 + rxDeltaNs;

    // TimeSync Client calculated timestamps (Static vs 802.3cx PDPDD)
    const calcTxMdi = comp
      ? T1 + (PDD1 + txDeltaNs)
      : T1 + PDD1;
    const calcRxMdi = comp
      ? actualT2 - (PDD2 + rxDeltaNs)
      : actualT2 - PDD2;

    const txErrNs = (actualTxMdi - calcTxMdi) + (sc.kind === 'ddmp-mismatch' ? extraStaticErrNs : 0);
    const rxErrNs = actualRxMdi - calcRxMdi;
    const netPathErrNs = sc.kind === 'rx-am-remove' ? rxErrNs : txErrNs;
    const clockOffsetErrNs = netPathErrNs / 2;

    return {
      rate, sc, comp, ddmpMode,
      T1, PDD1, LINK, PDD2,
      pdpddTxBits, pdpddRxBits,
      txNumBitHex: toHex16(pdpddTxBits),
      rxNumBitHex: toHex16(pdpddRxBits),
      txDeltaNs, rxDeltaNs, extraStaticErrNs,
      actualTxMdi, actualRxMdi, actualT2,
      calcTxMdi, calcRxMdi,
      txErrNs, rxErrNs, netPathErrNs, clockOffsetErrNs
    };
  }

  function create(options) {
    const { T, host, onMetrics } = options;
    if (!T || !host) return null;

    let renderer;
    try {
      renderer = new T.WebGLRenderer({ antialias: true, alpha: false });
    } catch {
      return null;
    }

    const canvas = renderer.domElement;
    canvas.setAttribute('aria-hidden', 'true');
    host.prepend(canvas);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(34, 1.6, 0.2, 260);
    const controls = new T.OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.1;
    controls.screenSpacePanning = true;
    controls.minDistance = 10;
    controls.maxDistance = 85;
    controls.minPolarAngle = 0.12;
    controls.maxPolarAngle = 1.5;
    controls.mouseButtons = { LEFT: T.MOUSE.PAN, MIDDLE: T.MOUSE.DOLLY, RIGHT: T.MOUSE.ROTATE };
    controls.touches = { ONE: T.TOUCH.PAN, TWO: T.TOUCH.DOLLY_ROTATE };

    scene.add(new T.HemisphereLight(0xffffff, 0x7b8ba3, 1.15));
    const keyLight = new T.DirectionalLight(0xffffff, 0.8);
    keyLight.position.set(-16, 30, 24);
    scene.add(keyLight);
    const rimLight = new T.DirectionalLight(0xb8d4ff, 0.35);
    rimLight.position.set(18, 16, -24);
    scene.add(rimLight);

    const textureCache = new Map();
    function makeBadgeTexture(text, bg, fg, border) {
      const key = text + '|' + bg + '|' + fg + '|' + (border || '');
      if (textureCache.has(key)) return textureCache.get(key);
      if (textureCache.size > 160) {
        const oldest = textureCache.keys().next().value;
        textureCache.get(oldest).dispose();
        textureCache.delete(oldest);
      }
      const c = document.createElement('canvas');
      c.width = 256;
      c.height = 96;
      const ctx = c.getContext('2d');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, c.width, c.height);
      if (border) {
        ctx.strokeStyle = border;
        ctx.lineWidth = 8;
        ctx.strokeRect(4, 4, c.width - 8, c.height - 8);
      }
      ctx.fillStyle = fg;
      ctx.font = '700 34px "IBM Plex Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(text).slice(0, 14), c.width / 2, c.height / 2 + 2);
      const tex = new T.CanvasTexture(c);
      tex.needsUpdate = true;
      textureCache.set(key, tex);
      return tex;
    }

    let theme = {};
    const themedEdges = [];
    const themedBoxes = [];
    let gridHelper;

    function readTheme() {
      theme = {
        bg: css('--scene-bg') || '#eef1f5',
        panel: css('--panel') || '#ffffff',
        ink: css('--ink') || '#18202b',
        muted: css('--muted') || '#687384',
        rule: css('--rule') || '#d5dbe3',
        box: css('--scene-box') || '#dde3eb',
        edge: css('--scene-edge') || '#8592a5'
      };
    }

    function mix(hex, target, amount) {
      return new T.Color(hex).lerp(new T.Color(target), amount);
    }

    function addBox(parent, w, h, d, color, opts = {}) {
      const geo = new T.BoxGeometry(w, h, d);
      const mat = new T.MeshLambertMaterial({
        color,
        transparent: opts.opacity != null && opts.opacity < 1,
        opacity: opts.opacity == null ? 1 : opts.opacity,
        emissive: opts.emissive || 0x000000,
        emissiveIntensity: opts.emissiveIntensity || 0
      });
      const mesh = new T.Mesh(geo, mat);
      const edgeMat = new T.LineBasicMaterial({
        color: opts.edgeColor != null ? opts.edgeColor : theme.edge,
        transparent: true,
        opacity: opts.edgeOpacity != null ? opts.edgeOpacity : 0.65
      });
      mesh.add(new T.LineSegments(new T.EdgesGeometry(geo), edgeMat));
      if (opts.edgeColor == null) themedEdges.push(edgeMat);
      if (opts.tint) themedBoxes.push({ mat, accent: opts.tint, amount: opts.amount || 0.24 });
      parent.add(mesh);
      return mesh;
    }

    readTheme();
    scene.background = new T.Color(theme.bg);
    renderer.setClearColor(new T.Color(theme.bg), 1);

    gridHelper = new T.GridHelper(72, 36, theme.rule, theme.rule);
    gridHelper.position.set(0, -2.55, 0);
    gridHelper.scale.z = 0.34;
    gridHelper.material.transparent = true;
    gridHelper.material.opacity = 0.28;
    scene.add(gridHelper);

    // =========================================================================
    // 1. STATIC HARDWARE ARCHITECTURE (Figure 90-1 / 90-2 / 90-3)
    // =========================================================================
    // gRS / TimeSync Client TX Block (Left)
    const txGrsBox = addBox(scene, 2.8, 3.6, 9.6, mix(theme.box, COLORS.planeXmii, 0.22).getHex(), {
      tint: COLORS.planeXmii, amount: 0.22, opacity: 0.88
    });
    txGrsBox.position.set(X_GRS, -0.35, 0);

    const txClientBadge = new T.Mesh(
      new T.PlaneGeometry(2.5, 1.0),
      new T.MeshBasicMaterial({ map: makeBadgeTexture('TX gRS / TS', '#0e7490', '#ffffff', '#22d3ee') })
    );
    txClientBadge.rotation.x = -Math.PI / 2;
    txClientBadge.position.set(X_GRS, 1.48, 0);
    scene.add(txClientBadge);

    // TX PCS Enclosure (wraps Actual track on +Z, leaves Ideal track visible on -Z)
    const txPcsBase = addBox(scene, 7.6, 0.45, 3.6, mix(theme.box, COLORS.actual, 0.25).getHex(), {
      tint: COLORS.actual, amount: 0.25
    });
    txPcsBase.position.set(X_TX_PCS, -1.9, Z_ACTUAL);

    // AM / Idle Injector Hopper perched above TX PCS (+Z track)
    const amInjector = addBox(scene, 2.1, 1.35, 1.8, mix(theme.box, COLORS.am, 0.48).getHex(), {
      edgeColor: COLORS.am, edgeOpacity: 0.85, opacity: 0.9
    });
    amInjector.position.set(X_AM_INJ, 3.15, Z_ACTUAL);
    const amChute = new T.Mesh(
      new T.CylinderGeometry(0.22, 0.36, 1.6, 10),
      new T.MeshLambertMaterial({ color: COLORS.am, transparent: true, opacity: 0.45, emissive: COLORS.am, emissiveIntensity: 0.2 })
    );
    amChute.position.set(X_AM_INJ, 1.75, Z_ACTUAL);
    scene.add(amChute);

    // RX PCS Enclosure + AM Remover Unit (+Z track on right)
    const rxPcsBase = addBox(scene, 6.4, 0.45, 3.6, mix(theme.box, COLORS.ideal, 0.24).getHex(), {
      tint: COLORS.ideal, amount: 0.24
    });
    rxPcsBase.position.set(X_RX_PCS, -1.9, Z_ACTUAL);

    const rxRemover = addBox(scene, 2.0, 1.25, 1.7, mix(theme.box, COLORS.negErr, 0.4).getHex(), {
      edgeColor: COLORS.negErr, edgeOpacity: 0.85, opacity: 0.9
    });
    rxRemover.position.set(X_RX_PCS, 3.1, Z_ACTUAL);

    // RX gRS / TimeSync Client Block (Far Right)
    const rxGrsBox = addBox(scene, 2.4, 3.6, 9.6, mix(theme.box, COLORS.ideal, 0.22).getHex(), {
      tint: COLORS.ideal, amount: 0.22, opacity: 0.88
    });
    rxGrsBox.position.set(X_RX_XMII + 2.2, -0.35, 0);

    // 4 Glowing Vertical Reference Planes (TX xMII, TX MDI, RX MDI, RX xMII)
    function makeReferencePlane(x, color, opacity) {
      const grp = new T.Group();
      grp.position.set(x, 0.3, 0);
      const planeMat = new T.MeshBasicMaterial({ color, transparent: true, opacity, side: T.DoubleSide, depthWrite: false });
      const plane = new T.Mesh(new T.PlaneGeometry(10.6, 4.4), planeMat);
      plane.rotation.y = Math.PI / 2;
      grp.add(plane);

      const frame = new T.LineSegments(
        new T.EdgesGeometry(new T.BoxGeometry(0.06, 4.4, 10.6)),
        new T.LineBasicMaterial({ color, transparent: true, opacity: 0.85 })
      );
      grp.add(frame);
      scene.add(grp);
      return { grp, planeMat };
    }

    const planeTxXmii = makeReferencePlane(X_TX_XMII, COLORS.planeXmii, 0.12);
    const planeTxMdi  = makeReferencePlane(X_TX_MDI,  COLORS.planeMdi,  0.16);
    const planeRxMdi  = makeReferencePlane(X_RX_MDI,  COLORS.planeMdi,  0.10);
    const planeRxXmii = makeReferencePlane(X_RX_XMII, COLORS.planeXmii, 0.12);

    // Dual Parallel 3D Waveguide Tracks (Rear = Ideal, Front = Actual)
    function makeTrack(z, color) {
      const span = X_RX_XMII - X_TX_XMII + 3.0;
      const cx = (X_TX_XMII + X_RX_XMII) / 2;
      const grp = new T.Group();
      grp.position.set(cx, -0.65, z);
      const rGeo = new T.BoxGeometry(span, 0.1, 0.14);
      const rMat = new T.MeshLambertMaterial({ color, transparent: true, opacity: 0.55, emissive: color, emissiveIntensity: 0.12 });
      const rf = new T.Mesh(rGeo, rMat); rf.position.z = 0.52;
      const rb = new T.Mesh(rGeo, rMat); rb.position.z = -0.52;
      const bed = new T.Mesh(
        new T.PlaneGeometry(span, 1.35),
        new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.08, side: T.DoubleSide, depthWrite: false })
      );
      bed.rotation.x = -Math.PI / 2;
      bed.position.y = -0.06;
      grp.add(rf, rb, bed);
      scene.add(grp);
      return { grp, rMat };
    }
    makeTrack(Z_IDEAL, COLORS.ideal);
    makeTrack(Z_ACTUAL, COLORS.actual);

    // 4-Lane Visual Rails (shown in Scenario 7: Multi-lane distribution/merging mirror demo)
    const multiLaneGroup = new T.Group();
    multiLaneGroup.visible = false;
    scene.add(multiLaneGroup);
    const laneRails = [];
    for (let l = 0; l < 4; l++) {
      const lz = Z_ACTUAL + (l - 1.5) * 0.56;
      const bar = new T.Mesh(
        new T.BoxGeometry(X_RX_PCS - X_TX_PCS, 0.09, 0.18),
        new T.MeshLambertMaterial({ color: COLORS.lane[l], emissive: COLORS.lane[l], emissiveIntensity: 0.25 })
      );
      bar.position.set((X_TX_PCS + X_RX_PCS) / 2, 0.15 + l * 0.16, lz);
      multiLaneGroup.add(bar);
      laneRails.push(bar);
    }

    // 802.3cx TX_NUM_BIT_CHANGE & RX_NUM_BIT_CHANGE Sideband Feedback Conduits!
    function buildSidebandBus(xFrom, xTo, color) {
      const curve = new T.CatmullRomCurve3([
        new T.Vector3(xFrom, 1.1, Z_ACTUAL),
        new T.Vector3((xFrom + xTo) / 2, 4.55, Z_ACTUAL * 0.55),
        new T.Vector3(xTo, 1.5, 0.6)
      ]);
      const mat = new T.MeshLambertMaterial({ color, transparent: true, opacity: 0.22, emissive: color, emissiveIntensity: 0 });
      const tube = new T.Mesh(new T.TubeGeometry(curve, 24, 0.09, 8, false), mat);
      scene.add(tube);

      const pulses = [];
      for (let i = 0; i < 4; i++) {
        const dot = new T.Mesh(
          new T.SphereGeometry(0.22, 10, 10),
          new T.MeshBasicMaterial({ color, transparent: true, opacity: 0 })
        );
        scene.add(dot);
        pulses.push(dot);
      }
      return { curve, mat, pulses };
    }
    const txSideband = buildSidebandBus(X_TX_PCS, X_GRS, COLORS.comp);
    const rxSideband = buildSidebandBus(X_RX_PCS, X_RX_XMII + 2.0, COLORS.comp);

    // =========================================================================
    // 2. 3D STREAM BLOCKS (Ideal Stream vs Actual Stream + AM Block + Error Bridge)
    // =========================================================================
    // Each stream consists of discrete 64B/66B-style conceptual blocks moving left → right:
    // [Idle0, Pre/SFD, DDMP(1st Sym), D1, D2, D3, Idle1]
    const BLOCK_W = 1.48;
    const BLOCK_GAP = 1.68;

    function createBlockSpec(kind, label, color, bgHex, isHollow) {
      const grp = new T.Group();
      const geo = new T.BoxGeometry(BLOCK_W, 0.78, 1.04);
      const mat = new T.MeshLambertMaterial({
        color,
        transparent: isHollow,
        opacity: isHollow ? 0.34 : 0.94,
        emissive: color,
        emissiveIntensity: kind === 'ddmp' || kind === 'am' ? 0.34 : 0.16
      });
      const mesh = new T.Mesh(geo, mat);
      const edgeMat = new T.LineBasicMaterial({
        color: isHollow ? 0x94a3b8 : 0xffffff,
        transparent: true,
        opacity: isHollow ? 0.65 : 0.45
      });
      mesh.add(new T.LineSegments(new T.EdgesGeometry(geo), edgeMat));
      grp.add(mesh);

      const topMat = new T.MeshBasicMaterial({
        map: makeBadgeTexture(label, bgHex, '#ffffff', kind === 'ddmp' ? '#e9d5ff' : kind === 'am' ? '#fed7aa' : null),
        transparent: isHollow,
        opacity: isHollow ? 0.8 : 1
      });
      const top = new T.Mesh(new T.PlaneGeometry(BLOCK_W * 0.92, 0.82), topMat);
      top.rotation.x = -Math.PI / 2;
      top.position.y = 0.41;
      grp.add(top);

      scene.add(grp);
      return { grp, mat, topMat, kind, label };
    }

    function buildStreamSet() {
      return [
        createBlockSpec('idle0', 'IDLE', COLORS.idle, '#334155', true),
        createBlockSpec('sfd',   'SFD',  COLORS.sfd,  '#6b21a8', false),
        createBlockSpec('ddmp',  'DDMP', COLORS.ddmp, '#581c87', false),
        createBlockSpec('d1',    'D1',   COLORS.data, '#1d4ed8', false),
        createBlockSpec('d2',    'D2',   COLORS.data, '#1e40af', false),
        createBlockSpec('idle1', 'IDLE', COLORS.idle, '#334155', true)
      ];
    }

    const idealBlocks = buildStreamSet();
    const actualBlocks = buildStreamSet();
    const amBlock = createBlockSpec('am', 'AM 标记', COLORS.am, '#c2410c', false);
    amBlock.grp.visible = false;

    // 3D Timestamp Error Bridge connecting Ideal DDMP and Actual DDMP!
    const bridgeGroup = new T.Group();
    bridgeGroup.visible = false;
    scene.add(bridgeGroup);

    const bridgeBarMat = new T.MeshBasicMaterial({ color: COLORS.err, transparent: true, opacity: 0.85 });
    const bridgeBar = new T.Mesh(new T.BoxGeometry(1, 0.14, 0.16), bridgeBarMat);
    bridgeGroup.add(bridgeBar);

    // Cross-track alignment laser beams at Ideal DDMP & Actual DDMP
    const guideMatA = new T.MeshBasicMaterial({ color: COLORS.ideal, transparent: true, opacity: 0.65 });
    const guideIdeal = new T.Mesh(new T.BoxGeometry(0.1, 0.08, 1), guideMatA);
    const guideMatB = new T.MeshBasicMaterial({ color: COLORS.err, transparent: true, opacity: 0.78 });
    const guideActual = new T.Mesh(new T.BoxGeometry(0.1, 0.08, 1), guideMatB);
    bridgeGroup.add(guideIdeal, guideActual);

    // Shaded error ribbon between Ideal X and Actual X at MDI
    const errRibbonMat = new T.MeshBasicMaterial({ color: COLORS.err, transparent: true, opacity: 0.22, side: T.DoubleSide, depthWrite: false });
    const errRibbon = new T.Mesh(new T.PlaneGeometry(1, Z_ACTUAL - Z_IDEAL), errRibbonMat);
    errRibbon.rotation.x = -Math.PI / 2;
    errRibbon.position.y = -0.35;
    bridgeGroup.add(errRibbon);

    // Laser flash rings when DDMP crosses xMII and MDI
    const flashRing = new T.Mesh(
      new T.TorusGeometry(0.9, 0.08, 10, 28),
      new T.MeshBasicMaterial({ color: COLORS.planeXmii, transparent: true, opacity: 0 })
    );
    flashRing.rotation.y = Math.PI / 2;
    flashRing.visible = false;
    scene.add(flashRing);

    // =========================================================================
    // 3. PROJECTED 3D HUD LABELS
    // =========================================================================
    const hudHost = document.createElement('div');
    hudHost.className = 'am3d-hud';
    host.appendChild(hudHost);

    function makeTag(cls) {
      const el = document.createElement('div');
      el.className = 'am3d-tag ' + cls;
      el.hidden = true;
      hudHost.appendChild(el);
      return el;
    }

    const tags = {
      txXmii: makeTag('is-plane'),
      txMdi:  makeTag('is-plane is-mdi'),
      rxMdi:  makeTag('is-plane is-mdi'),
      rxXmii: makeTag('is-plane'),
      amInj:  makeTag('is-am'),
      rxRem:  makeTag('is-rx'),
      sideband: makeTag('is-comp'),
      idealTrack: makeTag('is-ideal'),
      actualTrack: makeTag('is-actual'),
      deltaBadge: makeTag('is-delta')
    };

    // =========================================================================
    // 4. CAMERA PRESETS & INTERACTION
    // =========================================================================
    let camAnim = null, updatingControls = false, hasInitialFrame = false;

    function getCameraPreset(preset) {
      const aspect = Math.max(0.85, (host.clientWidth || 840) / Math.max(1, host.clientHeight || 450));
      const tanHalfV = Math.tan((camera.fov * Math.PI) / 360);
      const tanHalfH = tanHalfV * aspect;
      const halfW = 19.2;
      const fitDist = Math.max(33, (halfW / tanHalfH) * 1.06);

      if (preset === 'top') {
        return { pos: new T.Vector3(0, fitDist * 0.96, fitDist * 0.24), target: new T.Vector3(0, 0.1, 0) };
      }
      if (preset === 'side') {
        return { pos: new T.Vector3(-1.5, 4.2, fitDist * 0.92), target: new T.Vector3(-1.5, 0.3, 0) };
      }
      if (preset === 'am') {
        return { pos: new T.Vector3(X_AM_INJ + 1.5, 7.6, 15.5), target: new T.Vector3(X_AM_INJ, 0.6, Z_ACTUAL * 0.5) };
      }
      if (preset === 'mdi') {
        return { pos: new T.Vector3(X_TX_MDI + 1.2, 8.0, 15.2), target: new T.Vector3(X_TX_MDI, 0.4, 0) };
      }
      return { pos: new T.Vector3(0, fitDist * 0.44 + 0.8, fitDist * 0.88), target: new T.Vector3(0, 0.3, 0) };
    }

    function setCameraPreset(preset, instant = false) {
      const dest = getCameraPreset(preset);
      if (instant) {
        camera.position.copy(dest.pos);
        updatingControls = true;
        controls.target.copy(dest.target);
        controls.update();
        updatingControls = false;
        camAnim = null;
        renderFrame();
        return;
      }
      camAnim = {
        start: performance.now(),
        duration: 420,
        fromPos: camera.position.clone(),
        toPos: dest.pos,
        fromTarget: controls.target.clone(),
        toTarget: dest.target
      };
    }

    canvas.addEventListener('wheel', event => {
      event.preventDefault();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      const rect = canvas.getBoundingClientRect();
      const ndc = new T.Vector2(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((event.clientY - rect.top) / rect.height) * 2
      );
      const scale = event.deltaY < 0 ? 0.88 : 1 / 0.88;
      const ray = new T.Raycaster();
      ray.setFromCamera(ndc, camera);
      const plane = new T.Plane(new T.Vector3(0, 1, 0), 0);
      const hit = new T.Vector3();
      if (ray.ray.intersectPlane(plane, hit)) controls.target.lerp(hit, 1 - scale);
      const off = camera.position.clone().sub(controls.target);
      off.setLength(Math.min(85, Math.max(10, off.length() * scale)));
      camera.position.copy(controls.target).add(off);
      updatingControls = true;
      controls.update();
      updatingControls = false;
    }, { passive: false, capture: true });

    canvas.addEventListener('dblclick', () => setCameraPreset('iso'));

    // =========================================================================
    // 5. SIMULATION STATE & ANIMATION LOOP
    // =========================================================================
    let state = {
      rate: '200G',
      scenario: 'tx-am-before',
      compensate: false,
      ddmp: 'FIRST_SYMBOL',
      playing: true,
      speed: 1.0,
      progress: 0.62 // 0..1 continuous timeline
    };
    let lastTime = performance.now();
    let rafId = 0;

    function syncTheme() {
      const bg = css('--scene-bg') || '#eef1f5';
      if (bg.toLowerCase() === (theme.bg || '').toLowerCase()) return;
      readTheme();
      scene.background.set(theme.bg);
      renderer.setClearColor(new T.Color(theme.bg), 1);
      themedEdges.forEach(m => m.color.set(theme.edge));
      themedBoxes.forEach(b => b.mat.color.copy(mix(theme.box, b.accent, b.amount)));
      if (gridHelper) {
        scene.remove(gridHelper);
        gridHelper.geometry.dispose();
        gridHelper.material.dispose();
        gridHelper = new T.GridHelper(72, 36, theme.rule, theme.rule);
        gridHelper.position.set(0, -2.55, 0);
        gridHelper.scale.z = 0.34;
        gridHelper.material.transparent = true;
        gridHelper.material.opacity = 0.28;
        scene.add(gridHelper);
      }
    }

    function project(pos) {
      const v = pos.clone().project(camera);
      const vis = v.z >= -1 && v.z <= 1 && Math.abs(v.x) <= 1.05 && Math.abs(v.y) <= 1.05;
      return { x: (v.x * 0.5 + 0.5) * 100, y: (0.5 - v.y * 0.5) * 100, visible: vis };
    }

    function placeTag(el, show, pos, text, clsExtra) {
      if (!show) { el.hidden = true; return; }
      const pt = project(pos);
      el.hidden = !pt.visible;
      if (!pt.visible) return;
      if (el.textContent !== text) el.textContent = text;
      if (clsExtra !== undefined) el.dataset.state = clsExtra;
      el.style.setProperty('--x', pt.x.toFixed(2) + '%');
      el.style.top = pt.y.toFixed(2) + '%';
    }

    function updateScene(nowMs) {
      const nowSec = nowMs * 0.001;
      const pulse = 0.5 + 0.5 * Math.sin(nowSec * 6);
      const m = computeMetrics(state);
      const sc = m.sc;
      const p = state.progress; // 0 = before TX xMII, 0.28 = TX PCS AM event, 0.58 = TX MDI, 0.85 = RX PCS/xMII

      // Reference DDMP X along the timeline
      const ddmpIdealX = (X_TX_XMII - 1.8) + p * ((X_RX_XMII + 1.0) - (X_TX_XMII - 1.8));
      const ddmpIdx = state.ddmp === 'SFD' ? 1 : 2; // index 1 = SFD, index 2 = DDMP(1st symbol)

      // Smooth step activation for TX PCS event (around X_AM_INJ) and RX PCS event (around X_RX_PCS)
      const txEventT = Math.max(0, Math.min(1, (ddmpIdealX - (X_AM_INJ - 1.6)) / 2.2));
      const rxEventT = Math.max(0, Math.min(1, (ddmpIdealX - (X_RX_PCS - 1.4)) / 2.2));
      const ease = t => t * t * (3 - 2 * t);
      const txE = ease(txEventT);
      const rxE = ease(rxEventT);

      // Visual shift magnitude in 3D world units (1.85 units = 1 AM slot so delay is unmistakably visible!)
      const amShiftW = m.rate.hasAm ? 1.85 : 1.15;
      const idleShiftW = 1.25;

      // Update Ideal stream (Back Track Z_IDEAL)
      // Note: right = earlier in time (front of stream), left = later in time (trailing blocks)
      idealBlocks.forEach((b, i) => {
        const x = ddmpIdealX + (ddmpIdx - i) * BLOCK_GAP;
        b.grp.visible = x > X_GRS + 0.9 && x < X_RX_XMII + 1.4;
        b.grp.position.set(x, 0, Z_IDEAL);
        const isD = i === ddmpIdx;
        b.mat.emissiveIntensity = isD ? 0.45 + pulse * 0.25 : 0.14;
      });

      // Update Actual stream (Front Track Z_ACTUAL) according to scenario
      let ddmpActualX = ddmpIdealX;
      amBlock.grp.visible = false;
      multiLaneGroup.visible = sc.kind === 'lane-mirror';

      actualBlocks.forEach((b, i) => {
        let x = ddmpIdealX + (ddmpIdx - i) * BLOCK_GAP;
        let y = 0;
        let z = Z_ACTUAL;
        let hidden = false;

        if (sc.kind === 'am-insert') {
          // AM inserted AHEAD of DDMP (between Idle0 and SFD) -> delays SFD, DDMP, D1, D2 backward (-X)!
          if (i >= 1) x -= txE * amShiftW;
        } else if (sc.kind === 'am-replace') {
          // AM replaces Idle0 directly -> zero shift for SFD/DDMP/D1/D2!
          if (i === 0 && txE > 0.45) hidden = true;
        } else if (sc.kind === 'am-after') {
          // AM inserted AFTER DDMP (between D1 and D2) -> DDMP unaffected, only trailing D2/Idle1 delayed!
          if (i >= 4) x -= txE * amShiftW;
        } else if (sc.kind === 'idle-delete') {
          // Idle0 deleted ahead of DDMP -> SFD, DDMP, D1, D2 shift FORWARD (+X = earlier arrival at MDI!)
          if (i === 0 && txE > 0.35) hidden = true;
          if (i >= 1) x += txE * idleShiftW;
        } else if (sc.kind === 'rx-am-remove') {
          // Stream arrives at RX MDI carrying an AM ahead of DDMP; RX PCS removes AM -> shifts forward (+X) after RX PCS!
          if (i >= 1) x += rxE * amShiftW;
        } else if (sc.kind === 'ddmp-mismatch') {
          // SFD (index 1) and FIRST_SYMBOL (index 2) separated when AM inserts between them!
          if (i >= 2) x -= txE * (m.rate.hasAm ? amShiftW : 0.75);
        } else if (sc.kind === 'lane-mirror') {
          // Multi-lane skew occurs in TX PCS and is mirrored/canceled in RX PCS!
          const laneIdx = i % 4;
          const mirrorPhase = txE * (1 - rxE);
          z = Z_ACTUAL + (laneIdx - 1.5) * 0.56 * mirrorPhase;
          y = laneIdx * 0.16 * mirrorPhase;
          // Plus AM still introduces non-mirroring TX shift if present
          if (m.rate.hasAm && i >= 1) x -= txE * (amShiftW * 0.85);
        }

        b.grp.visible = !hidden && x > X_GRS + 0.9 && x < X_RX_XMII + 1.4;
        b.grp.position.set(x, y, z);
        if (i === ddmpIdx) ddmpActualX = x;
        b.mat.emissiveIntensity = i === ddmpIdx ? 0.5 + pulse * 0.3 : 0.15;
      });

      // Position the Orange 3D AM Block visibly dropping from AM Injector or lifting into RX Remover
      if (sc.kind === 'am-insert' || sc.kind === 'am-replace' || sc.kind === 'am-after' || sc.kind === 'ddmp-mismatch' || (sc.kind === 'lane-mirror' && m.rate.hasAm)) {
        const targetX = sc.kind === 'am-replace'
          ? ddmpIdealX + (ddmpIdx - 0) * BLOCK_GAP
          : sc.kind === 'am-after'
          ? ddmpIdealX + (ddmpIdx - 3.5) * BLOCK_GAP - txE * (amShiftW * 0.45)
          : sc.kind === 'ddmp-mismatch'
          ? ddmpIdealX + (ddmpIdx - 1.5) * BLOCK_GAP - txE * (amShiftW * 0.35)
          : ddmpIdealX + (ddmpIdx - 0.8) * BLOCK_GAP - txE * (amShiftW * 0.2);
        const dropY = (1 - txE) * 2.65;
        amBlock.grp.visible = txEventT > 0.05 && targetX > X_GRS + 1 && targetX < X_RX_XMII + 1.2;
        amBlock.grp.position.set(targetX, dropY, Z_ACTUAL);
        amBlock.mat.emissiveIntensity = 0.4 + pulse * 0.35;
      } else if (sc.kind === 'rx-am-remove') {
        const targetX = ddmpIdealX + (ddmpIdx - 0.8) * BLOCK_GAP;
        const liftY = rxE * 2.85;
        amBlock.grp.visible = rxEventT < 0.95 && targetX > X_GRS + 1 && targetX < X_RX_XMII + 1.2;
        amBlock.grp.position.set(targetX, liftY, Z_ACTUAL);
      }

      // Highlight AM Injector & RX Remover
      amChute.material.opacity = (sc.side === 'tx' || sc.side === 'both') && txEventT > 0 && txEventT < 1 ? 0.85 : 0.24;
      rxRemover.material.emissive.setHex(sc.kind === 'rx-am-remove' && rxEventT > 0 ? COLORS.negErr : 0x000000);
      rxRemover.material.emissiveIntensity = sc.kind === 'rx-am-remove' && rxEventT > 0 ? 0.35 + pulse * 0.3 : 0;

      // 802.3cx TX_NUM_BIT_CHANGE & RX_NUM_BIT_CHANGE Sideband Bus Animation
      const txBusOn = state.compensate && m.pdpddTxBits !== 0 && txEventT > 0.2;
      const rxBusOn = state.compensate && m.pdpddRxBits !== 0 && rxEventT > 0.2;
      txSideband.mat.opacity = txBusOn ? 0.88 : 0.16;
      txSideband.mat.emissiveIntensity = txBusOn ? 0.55 : 0;
      txSideband.pulses.forEach((dot, i) => {
        dot.visible = txBusOn;
        if (txBusOn) {
          const u = ((nowSec * 0.9 + i / 4) % 1);
          dot.position.copy(txSideband.curve.getPoint(u));
          dot.material.opacity = 0.95;
        }
      });
      rxSideband.mat.opacity = rxBusOn ? 0.88 : 0.16;
      rxSideband.mat.emissiveIntensity = rxBusOn ? 0.55 : 0;
      rxSideband.pulses.forEach((dot, i) => {
        dot.visible = rxBusOn;
        if (rxBusOn) {
          const u = ((nowSec * 0.9 + i / 4) % 1);
          dot.position.copy(rxSideband.curve.getPoint(u));
          dot.material.opacity = 0.95;
        }
      });

      // 3D Error Bridge between Ideal DDMP and Actual DDMP
      const gap = ddmpActualX - ddmpIdealX; // negative = delayed (actual behind ideal), positive = early
      const hasVisualGap = Math.abs(gap) > 0.15;
      bridgeGroup.visible = hasVisualGap;
      if (hasVisualGap) {
        const isCompensated = state.compensate && Math.abs(m.netPathErrNs) < 0.001;
        const bColor = isCompensated ? COLORS.comp : (gap > 0 ? COLORS.negErr : COLORS.err);
        const midX = (ddmpIdealX + ddmpActualX) / 2;

        bridgeBarMat.color.setHex(bColor);
        bridgeBar.scale.x = Math.abs(gap);
        bridgeBar.position.set(midX, 1.35, 0);

        guideIdeal.scale.z = Math.abs(Z_IDEAL) + 0.6;
        guideIdeal.position.set(ddmpIdealX, 1.35, Z_IDEAL / 2);

        guideMatB.color.setHex(bColor);
        guideActual.scale.z = Math.abs(Z_ACTUAL) + 0.6;
        guideActual.position.set(ddmpActualX, 1.35, Z_ACTUAL / 2);

        errRibbonMat.color.setHex(bColor);
        errRibbonMat.opacity = isCompensated ? 0.12 : (0.2 + pulse * 0.12);
        errRibbon.scale.x = Math.abs(gap);
        errRibbon.position.set(midX, -0.35, 0);
      }

      // Reference plane laser pulse when DDMP crosses TX xMII or TX MDI or RX xMII
      const nearTxXmii = Math.abs(ddmpIdealX - X_TX_XMII) < 0.9;
      const nearTxMdi  = Math.abs(ddmpIdealX - X_TX_MDI) < 1.1 || Math.abs(ddmpActualX - X_TX_MDI) < 1.1;
      const nearRxXmii = Math.abs(ddmpIdealX - X_RX_XMII) < 1.0;
      planeTxXmii.planeMat.opacity = nearTxXmii ? 0.34 : 0.11;
      planeTxMdi.planeMat.opacity  = nearTxMdi  ? 0.36 : 0.15;
      planeRxXmii.planeMat.opacity = nearRxXmii ? 0.34 : 0.11;

      if (nearTxXmii || nearTxMdi || nearRxXmii) {
        flashRing.visible = true;
        const fx = nearTxXmii ? X_TX_XMII : nearTxMdi ? X_TX_MDI : X_RX_XMII;
        const fcol = nearTxMdi ? COLORS.planeMdi : COLORS.planeXmii;
        flashRing.position.set(fx, 0.2, Z_ACTUAL);
        flashRing.scale.setScalar(0.95 + pulse * 0.45);
        flashRing.material.color.setHex(fcol);
        flashRing.material.opacity = 0.78;
      } else {
        flashRing.visible = false;
      }

      // Project crisp non-overlapping HUD tags in 3 clean depth tiers
      placeTag(tags.txXmii, true, new T.Vector3(X_TX_XMII, 2.75, -5.2), 'TX xMII · T1');
      placeTag(tags.txMdi,  true, new T.Vector3(X_TX_MDI,  2.75, -5.2), 'TX MDI 参考面');
      placeTag(tags.rxMdi,  true, new T.Vector3(X_RX_MDI,  2.75, -5.2), 'RX MDI');
      placeTag(tags.rxXmii, true, new T.Vector3(X_RX_XMII, 2.75, -5.2), 'RX xMII · T2');

      placeTag(tags.amInj, true, new T.Vector3(X_AM_INJ, 4.45, Z_ACTUAL),
        sc.kind === 'idle-delete' ? 'TX Idle 速率适配删除' : 'TX PCS · AM 注入 (' + (m.rate.hasAm ? m.rate.amBits + 'b' : 'Idle') + ')');
      placeTag(tags.rxRem, sc.kind === 'rx-am-remove' || sc.kind === 'lane-mirror',
        new T.Vector3(X_RX_PCS, 4.45, Z_ACTUAL),
        sc.kind === 'lane-mirror' ? 'RX Lane 合并（镜像抵消）' : 'RX PCS · AM 移除');

      const showSide = txBusOn || rxBusOn;
      placeTag(tags.sideband, showSide,
        new T.Vector3(txBusOn ? (X_TX_PCS + X_GRS) / 2 : (X_RX_PCS + X_RX_XMII + 1.2) / 2, 5.2, Z_ACTUAL * 0.4),
        txBusOn
          ? 'TX_NUM_BIT_CHANGE = ' + (m.pdpddTxBits > 0 ? '+' : '') + m.pdpddTxBits + ' bit (' + m.txNumBitHex + ')'
          : 'RX_NUM_BIT_CHANGE = ' + m.pdpddRxBits + ' bit (' + m.rxNumBitHex + ')');

      placeTag(tags.idealTrack,  true, new T.Vector3(-8.2, -1.55, Z_IDEAL - 1.35), '理想参照流（无 AM 扰动 · T1 + PDD1）');
      placeTag(tags.actualTrack, true, new T.Vector3(-8.2, -1.55, Z_ACTUAL + 1.55), '实际物理流（含 AM / Idle 动态时延）');

      // Dynamic Error / Compensation Banner pinned cleanly in top-center HUD band (never occludes 3D blocks!)
      const showDelta = hasVisualGap || sc.kind === 'am-replace' || sc.kind === 'am-after';
      let deltaTxt = '';
      let deltaState = 'ok';
      if (sc.kind === 'am-replace' || sc.kind === 'am-after') {
        deltaTxt = '✓ DDMP 未受偏移 · 误差 0.00 ns';
        deltaState = 'ok';
      } else if (state.compensate && Math.abs(m.netPathErrNs) < 0.001) {
        const rawNs = sc.kind === 'rx-am-remove' ? m.rxDeltaNs : m.txDeltaNs;
        deltaTxt = '✓ 802.3cx PDPDD 已补偿 ' + (rawNs >= 0 ? '+' : '') + rawNs.toFixed(2) + ' ns → 残余 0.00 ns';
        deltaState = 'comp';
      } else {
        const err = m.netPathErrNs;
        deltaTxt = '⚠ 未补偿 1588 误差：' + (err >= 0 ? '+' : '') + err.toFixed(2) + ' ns（钟差 ' + (m.clockOffsetErrNs >= 0 ? '+' : '') + m.clockOffsetErrNs.toFixed(2) + ' ns）';
        deltaState = 'err';
      }
      tags.deltaBadge.hidden = !showDelta;
      if (showDelta) {
        if (tags.deltaBadge.textContent !== deltaTxt) tags.deltaBadge.textContent = deltaTxt;
        tags.deltaBadge.dataset.state = deltaState;
        tags.deltaBadge.style.setProperty('--x', '50%');
        tags.deltaBadge.style.top = '22px';
      }

      if (onMetrics) onMetrics(m, p);
    }

    function renderFrame(nowMs = performance.now()) {
      syncTheme();
      const dt = Math.min(0.08, Math.max(0, (nowMs - lastTime) * 0.001));
      lastTime = nowMs;

      if (state.playing) {
        state.progress = (state.progress + dt * 0.145 * state.speed) % 1;
      }

      if (camAnim) {
        const t = Math.min(1, (nowMs - camAnim.start) / camAnim.duration);
        const ease = t * t * (3 - 2 * t);
        camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, ease);
        controls.target.lerpVectors(camAnim.fromTarget, camAnim.toTarget, ease);
        updatingControls = true;
        controls.update();
        updatingControls = false;
        if (t >= 1) camAnim = null;
      } else {
        updatingControls = true;
        controls.update();
        updatingControls = false;
      }

      updateScene(nowMs);
      renderer.render(scene, camera);
    }

    function loop(nowMs) {
      if (document.hidden) { rafId = 0; return; }
      renderFrame(nowMs);
      rafId = requestAnimationFrame(loop);
    }

    function resize() {
      const w = host.clientWidth, h = host.clientHeight;
      if (!w || !h) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      if (!hasInitialFrame) {
        hasInitialFrame = true;
        setCameraPreset('iso', true);
      }
    }

    new ResizeObserver(resize).observe(host);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !rafId) {
        lastTime = performance.now();
        rafId = requestAnimationFrame(loop);
      }
    });

    resize();
    rafId = requestAnimationFrame(loop);

    return {
      setState(patch) {
        Object.assign(state, patch);
        renderFrame(performance.now());
      },
      getState() { return { ...state }; },
      setCameraPreset,
      computeMetrics: () => computeMetrics(state)
    };
  }

  root.AM1588 = { RATES, SCENARIOS, computeMetrics, create };
})(window);
