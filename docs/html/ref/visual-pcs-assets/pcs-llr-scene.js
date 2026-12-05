/* UE 1.1 Link Layer Retry (LLR) interactive 3D visualization scene.
 * Follows UE Specification 1.1 Chapter 5.1 (LLR), 5.2.9 (LLR+CBFC),
 * 5.2.11 (CtlOS), and 5.3.2.1 (UE Link Negotiation Options TLV).
 */
(function (root) {
  'use strict';

  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  const COLORS = {
    portA: 0x357fc8,
    portB: 0xb46529,
    link: 0x62748c,
    data: 0x169c78,
    preamble: 0x22d3ee,
    replay: 0x8b5cf6,
    ack: 0x22c55e,
    nack: 0xf97316,
    init: 0x0ea5e9,
    echo: 0x14b8a6,
    bad: 0xd9383a,
    poisoned: 0xc026d3,
    bypass: 0x64748b,
    lldp: 0x4f46e5,
    tlv: 0xeab308,
    cbfc: 0xd99b16,
    warn: 0xe2a41f,
    pcsDown: 0xd9383a
  };

  const MODE_LAYOUT = {
    endpoint: { portX: 10.6, railZ: 2.85, baseDist: 28.5, target: [0, 0.5, 0] },
    main:     { portX: 21.5, railZ: 4.45, baseDist: 44.0, target: [0, 0.4, 0] },
    all:      { portX: 36.5, railZ: 5.15, baseDist: 66.0, target: [0, 0.2, 0] }
  };

  const MAX_BUFFER_SLOTS = 6;

  function create(options) {
    const { T, host, panel, stages, visibleStages, wireFormats, get, onOpenFormat } = options;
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
    const camera = new T.PerspectiveCamera(34, 1.6, 0.2, 320);

    let controls = null;
    if (T.OrbitControls) {
      controls = new T.OrbitControls(camera, canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.1;
      controls.screenSpacePanning = true;
      controls.minDistance = 8;
      controls.maxDistance = 115;
      controls.minPolarAngle = 0.18;
      controls.maxPolarAngle = 1.48;
      controls.mouseButtons = { LEFT: T.MOUSE.PAN, MIDDLE: T.MOUSE.DOLLY, RIGHT: T.MOUSE.ROTATE };
      controls.touches = { ONE: T.TOUCH.PAN, TWO: T.TOUCH.DOLLY_ROTATE };
    }

    // Lighting for clear 3D form in light & dark themes.
    const hemi = new T.HemisphereLight(0xffffff, 0x7b8ba3, 1.1);
    scene.add(hemi);
    const keyLight = new T.DirectionalLight(0xffffff, 0.78);
    keyLight.position.set(-14, 28, 24);
    scene.add(keyLight);
    const rimLight = new T.DirectionalLight(0xb8d4ff, 0.38);
    rimLight.position.set(18, 16, -22);
    scene.add(rimLight);

    // Cached dynamic textures for crisp 3D labels on slots and packets.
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
      ctx.font = '700 36px "IBM Plex Mono", Consolas, monospace';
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
    const themedPanels = [];
    let gridHelper;

    function readTheme() {
      theme = {
        bg: css('--scene-bg') || '#eef1f5',
        panel: css('--panel') || '#ffffff',
        ink: css('--ink') || '#18202b',
        muted: css('--muted') || '#687384',
        rule: css('--rule') || '#d5dbe3',
        box: css('--scene-box') || '#dde3eb',
        edge: css('--scene-edge') || '#8592a5',
        good: css('--good') || '#2f8a4c',
        bad: css('--bad') || '#cc2936',
        am: css('--am') || '#e2a41f'
      };
    }

    function mixColor(hexA, hexB, t) {
      return new T.Color(hexA).lerp(new T.Color(hexB), t);
    }

    function addOutlinedBox(parent, w, h, d, color, opts = {}) {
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
      const edges = new T.LineSegments(new T.EdgesGeometry(geo), edgeMat);
      mesh.add(edges);
      if (opts.edgeColor == null) themedEdges.push(edgeMat);
      if (opts.tintWithBox) themedPanels.push({ mat, accent: opts.tintWithBox, amount: opts.tintAmount || 0.25 });
      parent.add(mesh);
      return mesh;
    }

    readTheme();
    scene.background = new T.Color(theme.bg);
    renderer.setClearColor(new T.Color(theme.bg), 1);

    // Subtle bench grid under the link assembly.
    gridHelper = new T.GridHelper(96, 48, theme.rule, theme.rule);
    gridHelper.position.set(0, -2.35, 0);
    gridHelper.scale.z = 0.28;
    gridHelper.material.transparent = true;
    gridHelper.material.opacity = 0.28;
    scene.add(gridHelper);

    // =========================================================================
    // 1. PORT ARCHITECTURES (Port A & Port B — UE 1.1 Fig. 5-1 & Fig. 5-2)
    // =========================================================================
    function buildPort(side) {
      const isA = side === 'A';
      const sign = isA ? -1 : 1; // A on left (-X), B on right (+X)
      const txZ = isA ? 1 : -1;  // A TX is on +Z (forward), B TX is on -Z (reverse)
      const rxZ = -txZ;          // A RX is on -Z, B RX is on +Z
      const accent = isA ? COLORS.portA : COLORS.portB;
      const group = new T.Group();
      scene.add(group);

      // Base chassis plinth (PHY / MAC / LLR hardware enclosure)
      const chassis = addOutlinedBox(group, 6.2, 0.55, 8.6, mixColor(theme.box, accent, 0.22).getHex(), {
        tintWithBox: accent, tintAmount: 0.22
      });
      chassis.position.set(0, -1.95, 0);
      chassis.userData = { portFocus: side };

      // Main upright port housing wall (outer edge of port)
      const backplate = addOutlinedBox(group, 1.0, 4.9, 8.2, mixColor(theme.box, accent, 0.34).getHex(), {
        tintWithBox: accent, tintAmount: 0.34
      });
      backplate.position.set(sign * 2.4, 0.7, 0);
      backplate.userData = { portFocus: side };

      // Top MAC Client / LLC Deck (UE 1.1 Fig. 5-1 & 5-2)
      const clientDeck = addOutlinedBox(group, 4.6, 0.65, 7.6, mixColor(theme.box, accent, 0.28).getHex(), {
        tintWithBox: accent, tintAmount: 0.28
      });
      clientDeck.position.set(sign * 0.2, 3.35, 0);
      clientDeck.userData = { portFocus: side };

      // Port Header Decal on top deck
      const headerMat = new T.MeshBasicMaterial({
        map: makeBadgeTexture(isA ? 'PORT A' : 'PORT B', isA ? '#1f4f82' : '#7c4319', '#ffffff', isA ? '#60a5fa' : '#f59e0b')
      });
      const headerPlate = new T.Mesh(new T.PlaneGeometry(3.1, 1.05), headerMat);
      headerPlate.rotation.x = -Math.PI / 2;
      headerPlate.position.set(sign * 0.2, 3.7, 0);
      group.add(headerPlate);

      // LLR_status Beacon LED (UE 1.1 Table 5-10)
      const statusLed = new T.Mesh(
        new T.CylinderGeometry(0.32, 0.32, 0.22, 18),
        new T.MeshLambertMaterial({ color: COLORS.bypass, emissive: COLORS.bypass, emissiveIntensity: 0.45 })
      );
      statusLed.position.set(sign * -1.45, 3.74, 0);
      group.add(statusLed);

      // LLDP Agent / Options TLV Indicator Pod (UE 1.1 §5.3)
      const lldpPod = addOutlinedBox(group, 1.5, 0.52, 1.5, mixColor(theme.box, COLORS.lldp, 0.35).getHex(), {
        edgeColor: COLORS.lldp, edgeOpacity: 0.75
      });
      lldpPod.position.set(sign * -1.1, 4.05, 0);
      const lldpRing = new T.Mesh(
        new T.TorusGeometry(0.55, 0.08, 10, 24),
        new T.MeshBasicMaterial({ color: COLORS.tlv, transparent: true, opacity: 0.15 })
      );
      lldpRing.rotation.x = Math.PI / 2;
      lldpRing.position.set(sign * -1.1, 4.35, 0);
      group.add(lldpRing);

      // --- TX LLR Subsystem + 3D Replay Buffer Rack ---
      const txGroup = new T.Group();
      group.add(txGroup);

      // TX LLR Engine Housing
      const txBox = addOutlinedBox(txGroup, 3.4, 1.45, 2.5, mixColor(theme.box, accent, 0.32).getHex(), {
        tintWithBox: accent, tintAmount: 0.32
      });
      txBox.position.set(sign * -0.45, -0.75, txZ * 2.75);
      txBox.userData = { portFocus: side };

      // MAC Client → TX LLR Ingress Gate (visualizes BLOCK / DISCARD / ACCEPT)
      const txGate = new T.Mesh(
        new T.BoxGeometry(1.5, 0.24, 1.5),
        new T.MeshLambertMaterial({ color: COLORS.data, transparent: true, opacity: 0.35, emissive: COLORS.data, emissiveIntensity: 0.2 })
      );
      txGate.position.set(sign * -0.45, 2.45, txZ * 2.75);
      txGroup.add(txGate);

      // Vertical feed conduit from MAC Client to TX LLR
      const txFeed = new T.Mesh(
        new T.CylinderGeometry(0.14, 0.14, 2.2, 10),
        new T.MeshLambertMaterial({ color: accent, transparent: true, opacity: 0.4 })
      );
      txFeed.position.set(sign * -0.45, 1.95, txZ * 2.75);
      txGroup.add(txFeed);

      // LLR-Ineligible / BEST_EFFORT Bypass Rail (UE 1.1 Fig. 5-2: bypasses Replay Buffer!)
      const bypassCurve = new T.CatmullRomCurve3([
        new T.Vector3(sign * -1.25, 3.05, txZ * 2.75),
        new T.Vector3(sign * -2.25, 2.15, txZ * 3.85),
        new T.Vector3(sign * -2.35, 0.35, txZ * 3.85),
        new T.Vector3(sign * -2.2, -0.55, txZ * 2.75)
      ]);
      const bypassTube = new T.Mesh(
        new T.TubeGeometry(bypassCurve, 20, 0.085, 8, false),
        new T.MeshLambertMaterial({ color: COLORS.bypass, transparent: true, opacity: 0.32, emissive: COLORS.bypass, emissiveIntensity: 0 })
      );
      txGroup.add(bypassTube);

      // 3D Replay Buffer Rack Frame (stores unacknowledged LLR-eligible frame copies)
      const bufFrame = addOutlinedBox(txGroup, 2.55, 2.55, 1.95, mixColor(theme.box, COLORS.replay, 0.12).getHex(), {
        opacity: 0.22, edgeColor: accent, edgeOpacity: 0.65
      });
      bufFrame.position.set(sign * 0.45, 1.45, txZ * 2.75);

      const bufferSlots = [];
      for (let i = 0; i < MAX_BUFFER_SLOTS; i++) {
        const slotGeo = new T.BoxGeometry(2.05, 0.31, 1.45);
        const slotMat = new T.MeshLambertMaterial({
          color: theme.box,
          transparent: true,
          opacity: 0.14,
          emissive: 0x000000,
          emissiveIntensity: 0
        });
        const slotMesh = new T.Mesh(slotGeo, slotMat);
        const slotEdges = new T.LineSegments(
          new T.EdgesGeometry(slotGeo),
          new T.LineBasicMaterial({ color: theme.edge, transparent: true, opacity: 0.45 })
        );
        slotMesh.add(slotEdges);

        // Front & Top sequence number badge plane
        const decalMat = new T.MeshBasicMaterial({ transparent: true, opacity: 0 });
        const decalFront = new T.Mesh(new T.PlaneGeometry(1.72, 0.26), decalMat);
        decalFront.position.set(0, 0, txZ * 0.74);
        if (txZ < 0) decalFront.rotation.y = Math.PI;
        slotMesh.add(decalFront);

        const baseY = 0.42 + i * 0.39;
        slotMesh.position.set(sign * 0.45, baseY, txZ * 2.75);
        txGroup.add(slotMesh);
        bufferSlots.push({ mesh: slotMesh, mat: slotMat, edges: slotEdges, decalMat, baseY, seq: null });
      }

      // TX Timer Bar Gauges (replay_timer, data_age_timer, pcs_lost_status_timer)
      const timerBars = ['replay', 'age', 'pcs'].map((kind, idx) => {
        const bg = new T.Mesh(
          new T.BoxGeometry(0.16, 1.85, 0.16),
          new T.MeshLambertMaterial({ color: theme.rule, transparent: true, opacity: 0.35 })
        );
        bg.position.set(sign * 1.95, 1.3, txZ * (2.15 + idx * 0.55));
        txGroup.add(bg);
        const fill = new T.Mesh(
          new T.BoxGeometry(0.22, 1.85, 0.22),
          new T.MeshLambertMaterial({ color: COLORS.warn, emissive: COLORS.warn, emissiveIntensity: 0.25 })
        );
        fill.position.set(sign * 1.95, 0.38, txZ * (2.15 + idx * 0.55));
        fill.scale.y = 0.01;
        fill.visible = false;
        txGroup.add(fill);
        return { kind, bg, fill, baseY: 0.38 };
      });

      // --- RX LLR Subsystem + Sequence Validator & Discard Window Gate ---
      const rxGroup = new T.Group();
      group.add(rxGroup);

      const rxBox = addOutlinedBox(rxGroup, 3.4, 1.45, 2.5, mixColor(theme.box, accent, 0.26).getHex(), {
        tintWithBox: accent, tintAmount: 0.26
      });
      rxBox.position.set(sign * -0.45, -0.75, rxZ * 2.75);
      rxBox.userData = { portFocus: side };

      // RX Sequence Validator Portal Archway (glows green=SEND_ACKS, amber=SEND_NACK, red-orange=NACK_SENT Discard Window)
      const rxPortal = new T.Mesh(
        new T.TorusGeometry(1.12, 0.11, 12, 28),
        new T.MeshLambertMaterial({ color: COLORS.bypass, emissive: COLORS.bypass, emissiveIntensity: 0.25 })
      );
      rxPortal.rotation.y = Math.PI / 2;
      rxPortal.position.set(sign * -2.35, 0.45, rxZ * 2.75);
      rxGroup.add(rxPortal);

      // RX Discard Window Shield (translucent barrier across portal during NACK_SENT / SEND_NACK, UE 1.1 §5.2.9)
      const rxShield = new T.Mesh(
        new T.CircleGeometry(1.04, 24),
        new T.MeshBasicMaterial({ color: COLORS.nack, transparent: true, opacity: 0, side: T.DoubleSide, depthWrite: false })
      );
      rxShield.rotation.y = Math.PI / 2;
      rxShield.position.set(sign * -2.35, 0.45, rxZ * 2.75);
      rxGroup.add(rxShield);

      // RX Delivery Riser (RX LLR → MAC Client upward channel)
      const rxRiser = new T.Mesh(
        new T.CylinderGeometry(0.14, 0.14, 2.5, 10),
        new T.MeshLambertMaterial({ color: COLORS.ack, transparent: true, opacity: 0.35, emissive: COLORS.ack, emissiveIntensity: 0 })
      );
      rxRiser.position.set(sign * -0.45, 1.75, rxZ * 2.75);
      rxGroup.add(rxRiser);

      // RX Discard Chute (visualizes dropped bad-FCS / missing-seq / duplicate frames)
      const rxDropPad = new T.Mesh(
        new T.RingGeometry(0.38, 0.62, 20),
        new T.MeshBasicMaterial({ color: COLORS.bad, transparent: true, opacity: 0.12, side: T.DoubleSide })
      );
      rxDropPad.rotation.x = -Math.PI / 2;
      rxDropPad.position.set(sign * -2.35, -1.62, rxZ * 2.75);
      rxGroup.add(rxDropPad);

      // Internal Feedback Bus (RX LLR → Local TX CtlOS Generator, UE 1.1 §5.1.6)
      const fbBus = new T.Mesh(
        new T.BoxGeometry(0.24, 0.24, 4.4),
        new T.MeshLambertMaterial({ color: COLORS.ack, transparent: true, opacity: 0.28, emissive: COLORS.ack, emissiveIntensity: 0 })
      );
      fbBus.position.set(sign * 1.4, -0.75, 0);
      group.add(fbBus);

      return {
        side, sign, txZ, rxZ, accent, group,
        chassis, backplate, clientDeck, statusLed, lldpPod, lldpRing,
        txBox, txGate, txFeed, bypassTube, bypassCurve, bufFrame, bufferSlots, timerBars,
        rxBox, rxPortal, rxShield, rxRiser, rxDropPad, fbBus
      };
    }

    const ports = { A: buildPort('A'), B: buildPort('B') };

    // =========================================================================
    // 2. BIDIRECTIONAL WAVEGUIDES & SUBLAYER PIPELINE MODULES
    // =========================================================================
    const channels = { forward: null, reverse: null };
    function buildChannel(reverse) {
      const zSign = reverse ? -1 : 1;
      const color = reverse ? COLORS.portB : COLORS.portA;
      const grp = new T.Group();
      scene.add(grp);

      // Dual parallel waveguide rails
      const railGeo = new T.BoxGeometry(1, 0.1, 0.14);
      const railMat = new T.MeshLambertMaterial({ color, transparent: true, opacity: 0.55, emissive: color, emissiveIntensity: 0.12 });
      const railFront = new T.Mesh(railGeo, railMat);
      const railBack = new T.Mesh(railGeo, railMat);
      railFront.position.set(0, -0.15, 0.42);
      railBack.position.set(0, -0.15, -0.42);
      grp.add(railFront, railBack);

      // Translucent channel ribbon bed
      const bedMat = new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.08, side: T.DoubleSide, depthWrite: false });
      const bed = new T.Mesh(new T.PlaneGeometry(1, 1.3), bedMat);
      bed.rotation.x = -Math.PI / 2;
      bed.position.set(0, -0.22, 0);
      grp.add(bed);

      // Animated directional chevron pulses along the channel
      const chevrons = [];
      for (let i = 0; i < 7; i++) {
        const cone = new T.Mesh(
          new T.ConeGeometry(0.22, 0.62, 6),
          new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.55 })
        );
        cone.rotation.z = reverse ? Math.PI / 2 : -Math.PI / 2;
        cone.position.set(0, -0.15, 0);
        grp.add(cone);
        chevrons.push(cone);
      }

      // Mid-link physical medium interference / loss gate ring
      const mediumRing = new T.Mesh(
        new T.TorusGeometry(1.18, 0.075, 10, 28),
        new T.MeshLambertMaterial({ color: COLORS.link, transparent: true, opacity: 0.35, emissive: 0x000000 })
      );
      mediumRing.rotation.y = Math.PI / 2;
      mediumRing.position.set(0, 0.35, 0);
      grp.add(mediumRing);

      // Preemptive CtlOS in-frame background stream blocks (UE 1.1 §5.1.3.1.1 & §5.2.11.2)
      const streamGroup = new T.Group();
      streamGroup.visible = false;
      const streamLeft = addOutlinedBox(streamGroup, 3.2, 0.42, 0.85, COLORS.bypass, { opacity: 0.35, edgeColor: COLORS.bypass });
      streamLeft.position.set(-2.3, 0.45, 0);
      const streamRight = addOutlinedBox(streamGroup, 3.2, 0.42, 0.85, COLORS.bypass, { opacity: 0.35, edgeColor: COLORS.bypass });
      streamRight.position.set(2.3, 0.45, 0);
      const slotGlow = new T.Mesh(
        new T.BoxGeometry(1.2, 0.56, 1.0),
        new T.MeshBasicMaterial({ color: COLORS.warn, wireframe: true, transparent: true, opacity: 0.75 })
      );
      slotGlow.position.set(0, 0.45, 0);
      streamGroup.add(slotGlow);
      grp.add(streamGroup);

      return { reverse, zSign, color, group: grp, railFront, railBack, railMat, bed, bedMat, chevrons, mediumRing, streamGroup, streamLeft, streamRight, slotGlow };
    }
    channels.forward = buildChannel(false);
    channels.reverse = buildChannel(true);

    // Sublayer 3D Pipeline Modules (all 20 stages x 2 directions; dynamically placed per viewMode)
    const stageColors = i => {
      if (i === 0 || i === 19) return null; // Uses endpoint color
      if (i === 10) return COLORS.link;
      if (i === 7 || i === 13) return 0x6366f1; // RS-FEC
      if (i === 4 || i === 16 || i === 5 || i === 15) return 0x0891b2; // Transcode / Scramble
      if (i === 6 || i === 12 || i === 14) return 0xd97706; // AM
      if (i === 8 || i === 9 || i === 11) return 0x475569; // Lane / PMA
      return 0x2563eb; // xMII / 64B66B
    };

    const stageModules = [];
    for (const reverse of [false, true]) {
      stages.forEach(([name, format, description], i) => {
        const isEndpoint = i === 0 || i === 19;
        const side = i === 10 ? 'link' : ((i < 10) !== reverse ? 'a' : 'b');
        const baseColor = stageColors(i) || (side === 'a' ? COLORS.portA : COLORS.portB);
        const w = isEndpoint ? 2.4 : i === 10 ? 1.8 : 1.55;
        const h = isEndpoint ? 0.75 : 0.62;
        const d = isEndpoint ? 1.35 : 1.15;
        const mesh = addOutlinedBox(scene, w, h, d, baseColor, {
          opacity: 0.92,
          edgeOpacity: 0.75
        });
        mesh.userData = { name, format, description, reverse, color: baseColor, stage: i, side, isStage: true };

        // Top highlight strip on each 3D IC module
        const cap = new T.Mesh(
          new T.BoxGeometry(w * 0.84, 0.08, d * 0.84),
          new T.MeshBasicMaterial({ color: baseColor, transparent: true, opacity: 0.65 })
        );
        cap.position.y = h / 2 + 0.04;
        mesh.add(cap);

        const label = document.createElement('button');
        label.type = 'button';
        label.className = 'btn llr-hop-label llr-endpoint-' + side;
        label.textContent = name;
        const summary = document.createElement('small');
        summary.className = 'llr-stage-format';
        label.append(summary);
        label.onclick = () => onOpenFormat && onOpenFormat(mesh.userData);
        host.append(label);

        stageModules.push({ mesh, cap, label, summary, baseColor, stage: i, reverse, side });
      });
    }

    // =========================================================================
    // 3. COMPOSITE 3D PACKETS & CtlOS CAPSULES (UE 1.1 Wire Format Fidelity)
    // =========================================================================
    // 3A. Articulated Ethernet / LLR Frame (Modified Preamble + Payload + FCS Tail)
    function buildDataPacket() {
      const grp = new T.Group();
      const bodyGeo = new T.BoxGeometry(2.15, 0.72, 1.02);
      const bodyMat = new T.MeshLambertMaterial({ color: COLORS.data, emissive: COLORS.data, emissiveIntensity: 0.2 });
      const body = new T.Mesh(bodyGeo, bodyMat);
      body.add(new T.LineSegments(new T.EdgesGeometry(bodyGeo), new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45 })));
      grp.add(body);

      // Front Cap: 8B Preamble (Cyan = Modified LLR Preamble 0x7+frame_seq, Slate = Standard 0x55...)
      const preGeo = new T.BoxGeometry(0.68, 0.74, 1.05);
      const preMat = new T.MeshLambertMaterial({ color: COLORS.preamble, emissive: COLORS.preamble, emissiveIntensity: 0.35 });
      const preamble = new T.Mesh(preGeo, preMat);
      preamble.position.x = 1.42; // Front along +X (flipped via rotation.y for -X)
      grp.add(preamble);

      // Rear Cap: 4B FCS Tail (Green=GOOD, Red=BAD, Magenta=POISONED)
      const fcsGeo = new T.BoxGeometry(0.46, 0.74, 1.05);
      const fcsMat = new T.MeshLambertMaterial({ color: COLORS.ack, emissive: COLORS.ack, emissiveIntensity: 0.3 });
      const fcs = new T.Mesh(fcsGeo, fcsMat);
      fcs.position.x = -1.32;
      grp.add(fcs);

      // Top Badge Decal
      const topMat = new T.MeshBasicMaterial({ transparent: true });
      const topPlate = new T.Mesh(new T.PlaneGeometry(1.95, 0.78), topMat);
      topPlate.rotation.x = -Math.PI / 2;
      topPlate.position.y = 0.38;
      grp.add(topPlate);

      // Outer Aura Shell (visible for REPLAY / POISONED / BAD FCS)
      const auraGeo = new T.BoxGeometry(3.45, 1.05, 1.38);
      const auraMat = new T.MeshBasicMaterial({ color: COLORS.replay, wireframe: true, transparent: true, opacity: 0 });
      const aura = new T.Mesh(auraGeo, auraMat);
      grp.add(aura);

      // LLDP UE Options TLV Crest (visible on LLDP frames carrying UE TLV)
      const tlvCrest = new T.Mesh(
        new T.BoxGeometry(1.1, 0.28, 0.65),
        new T.MeshLambertMaterial({ color: COLORS.tlv, emissive: COLORS.tlv, emissiveIntensity: 0.35 })
      );
      tlvCrest.position.set(0, 0.52, 0);
      tlvCrest.visible = false;
      grp.add(tlvCrest);

      grp.userData = { isSignal: true };
      body.userData = preamble.userData = fcs.userData = { isSignal: true };
      grp.visible = false;
      scene.add(grp);
      return { group: grp, body, bodyMat, preamble, preMat, fcs, fcsMat, topPlate, topMat, aura, auraMat, tlvCrest };
    }

    // 3B. Compact 8-Byte CtlOS Capsule (0x5C / 0x4B · O=0x6)
    function buildCtlOSCapsule() {
      const grp = new T.Group();
      // Faceted hexagonal capsule (visually distinct & compact vs Data Frame!)
      const coreGeo = new T.CylinderGeometry(0.46, 0.46, 1.55, 6);
      coreGeo.rotateZ(Math.PI / 2);
      const coreMat = new T.MeshLambertMaterial({ color: COLORS.init, emissive: COLORS.init, emissiveIntensity: 0.35 });
      const core = new T.Mesh(coreGeo, coreMat);
      core.add(new T.LineSegments(new T.EdgesGeometry(coreGeo), new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55 })));
      grp.add(core);

      // O-code 0x6 / 0x5C metallic collar ring
      const collar = new T.Mesh(
        new T.TorusGeometry(0.56, 0.08, 10, 20),
        new T.MeshLambertMaterial({ color: 0xffffff, emissive: COLORS.init, emissiveIntensity: 0.4 })
      );
      collar.rotation.y = Math.PI / 2;
      grp.add(collar);

      // Pulsing outer signal ring
      const pulseRing = new T.Mesh(
        new T.TorusGeometry(0.76, 0.05, 8, 24),
        new T.MeshBasicMaterial({ color: COLORS.init, transparent: true, opacity: 0.55 })
      );
      pulseRing.rotation.y = Math.PI / 2;
      grp.add(pulseRing);

      // Directional nose cone
      const nose = new T.Mesh(
        new T.ConeGeometry(0.34, 0.52, 6),
        new T.MeshLambertMaterial({ color: 0xffffff, emissive: COLORS.init, emissiveIntensity: 0.45 })
      );
      nose.rotation.z = -Math.PI / 2;
      nose.position.x = 0.98;
      grp.add(nose);

      // Top text plate
      const topMat = new T.MeshBasicMaterial({ transparent: true });
      const topPlate = new T.Mesh(new T.PlaneGeometry(1.35, 0.52), topMat);
      topPlate.rotation.x = -Math.PI / 2;
      topPlate.position.y = 0.54;
      grp.add(topPlate);

      grp.userData = { isSignal: true };
      core.userData = collar.userData = nose.userData = { isSignal: true };
      grp.visible = false;
      scene.add(grp);
      return { group: grp, core, coreMat, collar, pulseRing, nose, topMat };
    }

    const dataPacket = buildDataPacket();
    const ctlosPacket = buildCtlOSCapsule();
    // Secondary packet for simultaneous bidirectional LLDP exchange
    const peerLldpPacket = buildDataPacket();

    // =========================================================================
    // 4. REUSABLE 3D FX POOL (Loss Burst, Discard Sparks, Replay Beam, Copy Clone)
    // =========================================================================
    const fxGroup = new T.Group();
    scene.add(fxGroup);

    // Loss / Discard burst shards (fixed pool, zero GC)
    const shards = [];
    for (let i = 0; i < 16; i++) {
      const angle = (i / 16) * Math.PI * 2;
      const elev = ((i % 3) - 1) * 0.65;
      const m = new T.Mesh(
        new T.OctahedronGeometry(0.22, 0),
        new T.MeshBasicMaterial({ color: COLORS.bad, transparent: true, opacity: 0 })
      );
      m.userData = { vx: Math.cos(angle) * 2.4, vy: 1.0 + elev * 1.8, vz: Math.sin(angle) * 2.0 };
      m.visible = false;
      fxGroup.add(m);
      shards.push(m);
    }

    // Expanding shockwave ring (used for Loss, ACK Release, INIT Echo, RX Delivery)
    const shockRing = new T.Mesh(
      new T.TorusGeometry(0.65, 0.08, 10, 28),
      new T.MeshBasicMaterial({ color: COLORS.bad, transparent: true, opacity: 0 })
    );
    shockRing.visible = false;
    fxGroup.add(shockRing);

    // Replay launch beam connecting buffer slot → TX wire launch point
    const beamMat = new T.MeshBasicMaterial({ color: COLORS.replay, transparent: true, opacity: 0 });
    const replayBeam = new T.Mesh(new T.CylinderGeometry(0.11, 0.11, 1, 8), beamMat);
    replayBeam.visible = false;
    fxGroup.add(replayBeam);

    // Copy-to-Buffer ghost clone (visualizes saving a copy into Replay Buffer on send!)
    const copyGhost = new T.Mesh(
      new T.BoxGeometry(1.75, 0.34, 1.15),
      new T.MeshBasicMaterial({ color: COLORS.preamble, transparent: true, opacity: 0, wireframe: false })
    );
    copyGhost.visible = false;
    fxGroup.add(copyGhost);

    // PCS Lost Status Warning Beacons (when PCS_status = FALSE)
    const pcsBeacons = [-2.2, 0, 2.2].map(offset => {
      const b = new T.Mesh(
        new T.OctahedronGeometry(0.45, 0),
        new T.MeshBasicMaterial({ color: COLORS.pcsDown, transparent: true, opacity: 0 })
      );
      b.position.set(offset, 1.35, 0);
      b.visible = false;
      fxGroup.add(b);
      return b;
    });

    // =========================================================================
    // 5. PROJECTED 3D DOM ANNOTATIONS (Replay Buffer, RX Gate, Link Status)
    // =========================================================================
    const hudLayer = document.createElement('div');
    hudLayer.className = 'llr-3d-hud';
    host.append(hudLayer);

    function makeHudTag(cls) {
      const el = document.createElement('div');
      el.className = 'llr-3d-tag ' + cls;
      el.hidden = true;
      hudLayer.append(el);
      return el;
    }

    const hudTags = {
      bufA: makeHudTag('is-buffer is-a'),
      bufB: makeHudTag('is-buffer is-b'),
      rxA: makeHudTag('is-rx is-a'),
      rxB: makeHudTag('is-rx is-b'),
      link: makeHudTag('is-link-alert'),
      lldpA: makeHudTag('is-lldp is-a'),
      lldpB: makeHudTag('is-lldp is-b')
    };

    // =========================================================================
    // 6. CAMERA PRESETS, SMOOTH TRANSITIONS & INTERACTION
    // =========================================================================
    let currentViewMode = 'endpoint';
    let currentPortX = MODE_LAYOUT.endpoint.portX;
    let currentRailZ = MODE_LAYOUT.endpoint.railZ;
    let baseDistance = 30;
    let camAnim = null;
    let hasInitialFrame = false;

    function getCameraTargetFor(preset, mode = currentViewMode) {
      const layout = MODE_LAYOUT[mode] || MODE_LAYOUT.endpoint;
      const px = layout.portX;
      const aspect = Math.max(0.85, (host.clientWidth || 720) / Math.max(1, host.clientHeight || 420));
      const tanHalfV = Math.tan((camera.fov * Math.PI) / 360);
      const tanHalfH = tanHalfV * aspect;
      const halfW = px + 4.4;
      const fitDist = Math.max(layout.baseDist, (halfW / tanHalfH) * 1.07);
      if (preset === 'top') {
        return { pos: new T.Vector3(0, fitDist * 0.92, fitDist * 0.38), target: new T.Vector3(0, 0.2, 0) };
      }
      if (preset === 'portA') {
        return { pos: new T.Vector3(-px + 3.2, 8.2, 14.8), target: new T.Vector3(-px + 0.3, 0.9, 0) };
      }
      if (preset === 'portB') {
        return { pos: new T.Vector3(px - 3.2, 8.2, 14.8), target: new T.Vector3(px - 0.3, 0.9, 0) };
      }
      return {
        pos: new T.Vector3(0, fitDist * 0.46 + 0.6, fitDist * 0.89),
        target: new T.Vector3(...layout.target)
      };
    }

    function setCameraPreset(preset, instant = false) {
      const dest = getCameraTargetFor(preset);
      baseDistance = dest.pos.distanceTo(dest.target);
      if (instant || !controls) {
        camera.position.copy(dest.pos);
        if (controls) {
          controls.target.copy(dest.target);
          controls.update();
        } else {
          camera.lookAt(dest.target);
        }
        camAnim = null;
        updateScaleReadout();
        renderNow();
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
      ensureLoop();
    }

    function updateScaleReadout() {
      const out = get('scale');
      if (!out || !controls) return;
      const dist = camera.position.distanceTo(controls.target);
      const pct = Math.round((baseDistance / Math.max(dist, 0.1)) * 100);
      out.textContent = Math.max(25, Math.min(400, pct)) + '%';
    }

    function zoomBy(factor) {
      if (!controls) return;
      const offset = camera.position.clone().sub(controls.target);
      const nextLen = Math.max(controls.minDistance, Math.min(controls.maxDistance, offset.length() / factor));
      offset.setLength(nextLen);
      camera.position.copy(controls.target).add(offset);
      controls.update();
      updateScaleReadout();
      renderNow();
    }

    // Cursor-anchored wheel zoom (matching pcs-cbfc-scene.js UX)
    canvas.addEventListener('wheel', event => {
      if (!controls) return;
      event.preventDefault();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      const rect = canvas.getBoundingClientRect();
      const ndc = new T.Vector2(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((event.clientY - rect.top) / rect.height) * 2
      );
      const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14;
      const ray = new T.Raycaster();
      ray.setFromCamera(ndc, camera);
      const plane = new T.Plane(new T.Vector3(0, 1, 0), 0);
      const hit = new T.Vector3();
      if (ray.ray.intersectPlane(plane, hit)) {
        controls.target.lerp(hit, 1 - 1 / factor);
      }
      zoomBy(factor);
    }, { passive: false, capture: true });

    // Raycast click & hover on 3D stages, packets, and port double-click focus
    const raycaster = new T.Raycaster();
    const pointerNdc = new T.Vector2();
    let pointerDown = null;
    let hoveredStage = null;

    function pickObject(event) {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      pointerNdc.set(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((event.clientY - rect.top) / rect.height) * 2
      );
      raycaster.setFromCamera(pointerNdc, camera);
      const targets = [];
      if (dataPacket.group.visible) targets.push(dataPacket.body, dataPacket.preamble, dataPacket.fcs);
      if (ctlosPacket.group.visible) targets.push(ctlosPacket.core, ctlosPacket.collar, ctlosPacket.nose);
      stageModules.forEach(m => { if (m.mesh.visible) targets.push(m.mesh); });
      const hit = raycaster.intersectObjects(targets, false)[0];
      return hit ? hit.object : null;
    }

    canvas.addEventListener('pointerdown', event => {
      if (event.button === 0) {
        pointerDown = { x: event.clientX, y: event.clientY, time: performance.now() };
      }
    });

    canvas.addEventListener('pointermove', event => {
      if (event.buttons) return;
      const hit = pickObject(event);
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      const stageHit = hit && hit.userData.isStage ? hit : null;
      if (hoveredStage !== stageHit) {
        hoveredStage = stageHit;
        renderNow();
      }
    });

    canvas.addEventListener('pointerup', event => {
      if (!pointerDown || event.button !== 0) return;
      const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y);
      pointerDown = null;
      if (moved > 5) return;
      const hit = pickObject(event);
      if (!hit || !onOpenFormat) return;
      if (hit.userData.isSignal) onOpenFormat(null);
      else if (hit.userData.isStage) onOpenFormat(hit.userData);
    });

    canvas.addEventListener('dblclick', event => {
      const rect = canvas.getBoundingClientRect();
      pointerNdc.set(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((event.clientY - rect.top) / rect.height) * 2
      );
      raycaster.setFromCamera(pointerNdc, camera);
      const portMeshes = [ports.A.chassis, ports.A.backplate, ports.A.clientDeck, ports.B.chassis, ports.B.backplate, ports.B.clientDeck];
      const hit = raycaster.intersectObjects(portMeshes, false)[0];
      if (hit && hit.object.userData.portFocus === 'A') setCameraPreset('portA');
      else if (hit && hit.object.userData.portFocus === 'B') setCameraPreset('portB');
      else setCameraPreset('iso');
    });

    let updatingControls = false;
    if (controls) {
      controls.addEventListener('change', () => {
        if (updatingControls) return;
        updateScaleReadout();
        ensureLoop();
      });
    }

    // =========================================================================
    // 7. LAYOUT & STATE SYNCHRONIZATION
    // =========================================================================
    let lastSnapshot = null;

    function applyLayout(mode) {
      currentViewMode = mode || 'endpoint';
      const layout = MODE_LAYOUT[currentViewMode] || MODE_LAYOUT.endpoint;
      currentPortX = layout.portX;
      currentRailZ = layout.railZ;

      ports.A.group.position.set(-currentPortX, 0, 0);
      ports.B.group.position.set(currentPortX, 0, 0);

      // Update channel span between inner port faces
      const span = Math.max(4, (currentPortX - 2.65) * 2);
      [channels.forward, channels.reverse].forEach(ch => {
        ch.group.position.set(0, 0, ch.zSign * currentRailZ);
        ch.railFront.scale.x = span;
        ch.railBack.scale.x = span;
        ch.bed.scale.x = span;
      });
    }

    function stateColorHex(state) {
      if (state === 'ADVANCE' || state === 'SEND_ACKS') return COLORS.ack;
      if (state === 'REPLAY') return COLORS.replay;
      if (state === 'INIT') return COLORS.init;
      if (state === 'SEND_NACK') return COLORS.warn;
      if (state === 'NACK_SENT') return COLORS.nack;
      if (state === 'FLUSH') return COLORS.bad;
      return COLORS.bypass;
    }

    function classifyStep(snap) {
      const sim = snap.simulation;
      const title = snap.title || '';
      const note = snap.note || '';
      const type = snap.type || 0;
      const isNegotiationPreset = snap.negotiating;
      const isLldpSim = Boolean(sim && title.includes('LLDP'));
      const isOperationalStep = snap.scenario === 'negotiation' && snap.index === snap.total - 1;
      const isUnsupportedFinal = snap.scenario === 'unsupported' && snap.index === snap.total - 1;
      const isInitRxLocal = snap.scenario === 'init' && snap.index === 1;
      const isCbfcCf = title.includes('CF_Update');
      const isCbfcCc = title.includes('CC_Update');
      const isTypeA = title.includes('Type A');
      const isPoisoned = Boolean(
        sim?.counter?.includes('poisoned') ||
        sim?.rxResult?.includes('frame_bad') ||
        note.includes('Poisoned') || note.includes('frame_bad')
      );
      const isBadFcs = Boolean(sim?.badFcs || sim?.rxResult?.includes('FCS 错误'));
      const isMissing = Boolean(sim?.rxResult?.includes('序号缺口') || sim?.counter?.includes('rx_missing_seq') || (snap.scenario === 'replay' && snap.index === 1));
      const isDuplicate = Boolean(sim?.rxResult?.includes('重复') || sim?.counter?.includes('rx_duplicate_seq'));
      const isInvalidRx = Boolean(sim?.rxResult?.includes('无效'));
      const isDiscardedAtRx = Boolean(isBadFcs || isMissing || isDuplicate || isInvalidRx || sim?.rxResult === '丢弃');
      const isReplay = Boolean(sim?.replay || (snap.scenario === 'replay' && (snap.index === 3 || snap.index === 4)));
      const isFlush = Boolean(sim?.txState === 'FLUSH' || title === 'FLUSH');
      const isPcsDown = Boolean((sim && Number.isFinite(sim.pcsAt)) || title.includes('PCS_status = FALSE') || title.includes('PCS 失锁'));
      const upperFrame = sim?.upperFrame || (isUnsupportedFinal ? 'BEST_EFFORT' : null);
      const isBypass = upperFrame === 'BEST_EFFORT' || isTypeA || isUnsupportedFinal;
      const isCtlOS = type >= 1 && type <= 4 || isCbfcCf;

      let hasWire = true;
      if (sim) {
        hasWire = Boolean(sim.wire || sim.upperFrame || isLldpSim || isCbfcCf || isCbfcCc || isTypeA);
      } else {
        hasWire = !isOperationalStep && !isInitRxLocal;
      }

      return {
        isNegotiationPreset, isLldpSim, isOperationalStep, isUnsupportedFinal, isInitRxLocal,
        isCbfcCf, isCbfcCc, isTypeA, isPoisoned, isBadFcs, isMissing, isDuplicate,
        isInvalidRx, isDiscardedAtRx, isReplay, isFlush, isPcsDown, upperFrame, isBypass,
        isCtlOS, hasWire
      };
    }

    function updatePortVisuals(snap, info, nowSec) {
      const sender = snap.simulation?.sender || 'A';
      const receiver = sender === 'A' ? 'B' : 'A';
      const pulse = 0.5 + 0.5 * Math.sin(nowSec * 5.2);

      ['A', 'B'].forEach(side => {
        const port = ports[side];
        const st = snap.portStates?.[side] || { tx: '—', rx: '—' };
        const isSender = side === sender;
        const isReceiver = side === receiver;
        const portBuf = snap.portBuffers?.[side];
        const items = portBuf ? portBuf.current : (isSender ? (snap.bufferItems || []) : []);
        const prevItems = portBuf ? portBuf.prev : (isSender ? (snap.prevBufferItems || []) : []);

        // 1. LLR_status LED
        const ledColor = info.isPcsDown ? COLORS.pcsDown
          : info.isOperationalStep ? COLORS.ack
          : stateColorHex(st.tx !== '—' ? st.tx : st.rx);
        port.statusLed.material.color.setHex(ledColor);
        port.statusLed.material.emissive.setHex(ledColor);
        port.statusLed.material.emissiveIntensity = (st.tx === 'FLUSH' || info.isPcsDown) ? 0.35 + pulse * 0.65 : 0.45;

        // 2. LLDP Pod ring glow during negotiation
        const lldpActive = info.isNegotiationPreset || info.isLldpSim;
        port.lldpRing.material.opacity = lldpActive ? (info.isOperationalStep ? 0.95 : 0.45 + pulse * 0.5) : 0.14;
        port.lldpRing.material.color.setHex(info.isOperationalStep ? COLORS.ack : (info.isUnsupportedFinal ? COLORS.bad : COLORS.tlv));

        // 3. TX Gate (BLOCK / DISCARD / BEST_EFFORT / ACCEPT)
        const txBlocked = isSender && (info.upperFrame === 'BLOCK' || (snap.title || '').includes('等待窗口'));
        const txDiscarded = isSender && info.upperFrame === 'DISCARD';
        const txBypass = isSender && info.isBypass;
        if (txBlocked) {
          port.txGate.material.color.setHex(COLORS.warn);
          port.txGate.material.emissive.setHex(COLORS.warn);
          port.txGate.material.opacity = 0.72 + pulse * 0.25;
        } else if (txDiscarded) {
          port.txGate.material.color.setHex(COLORS.bad);
          port.txGate.material.emissive.setHex(COLORS.bad);
          port.txGate.material.opacity = 0.75 + pulse * 0.25;
        } else if (st.tx === 'REPLAY') {
          port.txGate.material.color.setHex(COLORS.replay);
          port.txGate.material.emissive.setHex(COLORS.replay);
          port.txGate.material.opacity = 0.55;
        } else {
          port.txGate.material.color.setHex(COLORS.data);
          port.txGate.material.emissive.setHex(COLORS.data);
          port.txGate.material.opacity = isSender ? 0.4 : 0.18;
        }

        // Bypass rail glow when LLR-ineligible / BEST_EFFORT
        port.bypassTube.material.opacity = txBypass ? 0.92 : 0.22;
        port.bypassTube.material.emissiveIntensity = txBypass ? 0.45 + pulse * 0.35 : 0;

        // 4. 3D Replay Buffer Slots (supports both single-direction and full-duplex independent buffers)
        const isAckInFlight = (snap.type === 1 || snap.type === 2) && prevItems.length > items.length && isSender;
        const ackArrived = isAckInFlight && snap.progress >= 0.8;
        const displayItems = isAckInFlight && snap.progress < 0.96 ? prevItems : items;
        const releasingSet = new Set(ackArrived ? prevItems.filter(s => !items.includes(s)) : []);
        const releaseT = ackArrived ? Math.min(1, (snap.progress - 0.8) / 0.2) : 0;

        port.bufFrame.material.color.setHex(
          st.tx === 'FLUSH' ? COLORS.bad : st.tx === 'REPLAY' ? COLORS.replay : port.accent
        );
        port.bufFrame.material.opacity = (st.tx === 'REPLAY' || st.tx === 'FLUSH') ? 0.34 : 0.18;

        port.bufferSlots.forEach((slot, idx) => {
          const seqStr = displayItems[idx];
          const occupied = seqStr !== undefined;
          slot.seq = seqStr || null;
          if (!occupied) {
            slot.mat.color.set(theme.box);
            slot.mat.emissive.setHex(0x000000);
            slot.mat.emissiveIntensity = 0;
            slot.mat.opacity = 0.13;
            slot.decalMat.opacity = 0;
            slot.mesh.position.y = slot.baseY;
            slot.mesh.scale.set(1, 1, 1);
            return;
          }

          const isBeingReplayed = isSender && info.isReplay && String(snap.seq) === String(seqStr);
          const isReleasing = releasingSet.has(seqStr);
          const isFlushing = isSender && info.isFlush;

          let col = port.accent;
          if (isFlushing) col = COLORS.bad;
          else if (isReleasing) col = COLORS.ack;
          else if (isBeingReplayed) col = COLORS.replay;
          else if (st.tx === 'REPLAY') col = 0x7c3aed;

          slot.mat.color.setHex(col);
          slot.mat.emissive.setHex(col);
          slot.mat.emissiveIntensity = isBeingReplayed ? 0.55 + pulse * 0.35 : isReleasing ? 0.72 : 0.22;
          slot.mat.opacity = isReleasing ? Math.max(0.18, 1 - releaseT * 0.82) : 0.94;
          slot.mesh.position.y = slot.baseY + (isReleasing ? releaseT * 0.48 : 0);
          const sc = isBeingReplayed ? 1 + pulse * 0.08 : 1;
          slot.mesh.scale.set(sc, sc, sc);

          const labelText = seqStr.startsWith('0x') ? seqStr : 'seq ' + seqStr;
          const bgHex = isBeingReplayed ? '#5b21b6' : isReleasing ? '#15803d' : (side === 'A' ? '#1e4e82' : '#7a3f15');
          slot.decalMat.map = makeBadgeTexture(labelText, bgHex, '#ffffff', null);
          slot.decalMat.opacity = slot.mat.opacity;
          slot.decalMat.needsUpdate = true;
        });

        // 5. TX Timer Bars (from simulation replayAt / ageAt / pcsAt)
        const sim = snap.simulation;
        const timerConfigs = [
          { idx: 0, at: sim?.replayAt, maxKey: 'replay_timer_max', color: COLORS.warn },
          { idx: 1, at: sim?.ageAt, maxKey: 'data_age_timer_max', color: COLORS.nack },
          { idx: 2, at: sim?.pcsAt, maxKey: 'pcs_lost_status_timer_max', color: COLORS.bad }
        ];
        timerConfigs.forEach(cfg => {
          const bar = port.timerBars[cfg.idx];
          const active = isSender && sim && Number.isFinite(cfg.at);
          bar.fill.visible = active;
          if (active) {
            const maxInput = document.querySelector('#llr-register-' + side.toLowerCase() + ' [name="' + cfg.maxKey + '"]');
            const maxVal = Math.max(1, Number(maxInput?.value) || 1000);
            const remaining = Math.max(0, cfg.at - sim.time);
            const ratio = Math.max(0.12, Math.min(1, 1 - remaining / maxVal));
            bar.fill.scale.y = ratio;
            bar.fill.position.y = bar.baseY + (ratio * 1.85) / 2;
            bar.fill.material.color.setHex(cfg.color);
            bar.fill.material.emissive.setHex(cfg.color);
            bar.fill.material.emissiveIntensity = ratio > 0.85 ? 0.5 + pulse * 0.5 : 0.25;
          }
        });

        // 6. RX Sequence Gate Portal & Discard Window Shield (UE 1.1 Fig. 5-4 & §5.2.9)
        const rxState = st.rx;
        const portalCol = stateColorHex(rxState);
        port.rxPortal.material.color.setHex(portalCol);
        port.rxPortal.material.emissive.setHex(portalCol);
        const inDiscardWindow = rxState === 'NACK_SENT' || rxState === 'SEND_NACK';
        port.rxPortal.material.emissiveIntensity = inDiscardWindow ? 0.45 + pulse * 0.45 : (rxState === 'SEND_ACKS' ? 0.35 : 0.12);
        port.rxShield.material.color.setHex(rxState === 'NACK_SENT' ? COLORS.nack : COLORS.warn);
        port.rxShield.material.opacity = inDiscardWindow ? (0.28 + pulse * 0.18) : 0;

        // RX Delivery Riser & Feedback Bus glow
        const rxDelivering = isReceiver && info.hasWire && !info.isLost && !info.isDiscardedAtRx && !info.isCtlOS && !info.isNegotiationPreset && !info.isLldpSim && snap.progress > 0.78;
        port.rxRiser.material.color.setHex(info.isPoisoned ? COLORS.poisoned : COLORS.ack);
        port.rxRiser.material.emissive.setHex(info.isPoisoned ? COLORS.poisoned : COLORS.ack);
        port.rxRiser.material.opacity = rxDelivering ? 0.92 : 0.25;
        port.rxRiser.material.emissiveIntensity = rxDelivering ? 0.65 : 0;

        const rxRejecting = isReceiver && info.isDiscardedAtRx && snap.progress > 0.72;
        port.rxDropPad.material.opacity = rxRejecting ? (0.6 + pulse * 0.35) : 0.12;

        const sendingFb = isReceiver && info.isCtlOS && snap.reverse === (side === 'B');
        port.fbBus.material.color.setHex(snap.type === 2 ? COLORS.nack : COLORS.ack);
        port.fbBus.material.emissive.setHex(snap.type === 2 ? COLORS.nack : COLORS.ack);
        port.fbBus.material.opacity = sendingFb ? 0.85 : 0.2;
        port.fbBus.material.emissiveIntensity = sendingFb ? 0.55 : 0;
      });
    }

    function updateChannelsAndStages(snap, info, nowSec) {
      const selection = visibleStages[currentViewMode];
      const activeReverse = snap.reverse;
      const span = Math.max(4, (currentPortX - 2.65) * 2);
      const halfSpan = span / 2;

      [channels.forward, channels.reverse].forEach(ch => {
        const isActiveDir = ch.reverse === activeReverse && info.hasWire;
        const railCol = info.isPcsDown ? COLORS.pcsDown : ch.color;
        ch.railMat.color.setHex(railCol);
        ch.railMat.emissive.setHex(railCol);
        ch.railMat.opacity = info.isPcsDown ? 0.85 : (isActiveDir ? 0.82 : 0.32);
        ch.railMat.emissiveIntensity = info.isPcsDown ? (0.4 + 0.4 * Math.sin(nowSec * 9)) : (isActiveDir ? 0.28 : 0.05);
        ch.bedMat.color.setHex(railCol);
        ch.bedMat.opacity = info.isPcsDown ? 0.16 : (isActiveDir ? 0.13 : 0.04);

        // Animate chevron pulses along waveguide
        const dir = ch.reverse ? -1 : 1;
        const speed = snap.reducedMotion ? 0 : (isActiveDir ? 0.42 : 0.14);
        ch.chevrons.forEach((cone, idx) => {
          const frac = ((idx / ch.chevrons.length) + (nowSec * speed)) % 1;
          cone.position.x = dir * (-halfSpan + 0.8 + frac * (span - 1.6));
          cone.material.color.setHex(railCol);
          cone.material.opacity = info.isPcsDown ? 0.15 : (isActiveDir ? 0.72 : 0.22);
        });

        // Physical link interference ring
        const showLossRing = isActiveDir && snap.isLost;
        ch.mediumRing.visible = currentViewMode !== 'all';
        ch.mediumRing.material.color.setHex(info.isPcsDown || showLossRing ? COLORS.bad : COLORS.link);
        ch.mediumRing.material.emissive.setHex(info.isPcsDown || showLossRing ? COLORS.bad : 0x000000);
        ch.mediumRing.material.emissiveIntensity = (info.isPcsDown || showLossRing) ? 0.65 : 0;
        ch.mediumRing.material.opacity = (info.isPcsDown || showLossRing) ? 0.9 : 0.26;
        ch.mediumRing.rotation.x = showLossRing ? nowSec * 1.8 : 0;

        // Preemptive in-frame CtlOS stream visual (UE 1.1 §5.1.3.1.1 & §5.2.11.2)
        const showInFrame = isActiveDir && Boolean(snap.simulation?.inFrame) && info.isCtlOS;
        ch.streamGroup.visible = showInFrame;
        if (showInFrame) {
          const travelX = dir * (-halfSpan + 1.5 + snap.progress * (span - 3.0));
          ch.streamGroup.position.x = travelX;
        }
      });

      // Position & highlight 3D sublayer stage modules
      const stageSpan = currentPortX - 3.8;
      const summaries = snap.summaries || [];
      stageModules.forEach(entry => {
        const { mesh, cap, label, summary, stage, reverse, baseColor } = entry;
        const slot = selection ? selection.indexOf(stage) : stage;
        const isEndpoint = currentViewMode === 'endpoint';
        mesh.visible = slot !== -1;
        if (!mesh.visible) {
          label.hidden = true;
          return;
        }

        const count = (selection || stages).length;
        const norm = count > 1 ? (2 * slot / (count - 1) - 1) : 0;
        const dir = reverse ? -1 : 1;
        const x = isEndpoint
          ? (stage === 0 ? -1 : 1) * (currentPortX - 3.35) * dir
          : norm * stageSpan * dir;
        const z = (reverse ? -1 : 1) * currentRailZ;
        mesh.position.set(x, -0.58, z);

        const enabled = reverse === activeReverse;
        const travelX = dir * (-halfSpan + snap.progress * span);
        const isNearPacket = enabled && info.hasWire && Math.abs(travelX - x) < (currentViewMode === 'all' ? 2.2 : 3.4);
        const isHovered = hoveredStage === mesh;

        mesh.material.color.setHex(baseColor);
        if (!enabled) mesh.material.color.multiplyScalar(0.5);
        mesh.material.emissive.setHex(isNearPacket || isHovered ? baseColor : 0x000000);
        mesh.material.emissiveIntensity = isHovered ? 0.55 : isNearPacket ? 0.42 : 0;
        cap.material.opacity = isNearPacket || isHovered ? 1 : (enabled ? 0.65 : 0.25);

        // Keep labels crisp: in `all` mode hide inactive-direction labels unless hovered
        const showLabel = currentViewMode !== 'all' || enabled || isHovered;
        label.hidden = !showLabel;
        label.classList.toggle('is-inactive', !enabled);
        label.classList.toggle('is-active-hop', isNearPacket);
        // Forward (+Z) labels sit cleanly below front rail; Reverse (-Z) labels sit cleanly above rear rail
        label.classList.toggle('llr-hop-below', !reverse);
        label.classList.toggle('llr-hop-stagger', !isEndpoint && slot % 2 === 1);

        const summaryIndex = visibleStages.main.indexOf(stage);
        summary.textContent = selection && enabled && info.hasWire && summaries[summaryIndex] ? summaries[summaryIndex] : '';
      });

      // PCS Lost Warning Beacons
      pcsBeacons.forEach((b, idx) => {
        b.visible = info.isPcsDown;
        if (info.isPcsDown) {
          b.rotation.y = nowSec * 2.5 + idx;
          b.position.y = 1.2 + Math.sin(nowSec * 5 + idx) * 0.22;
          b.material.opacity = 0.65 + 0.35 * Math.sin(nowSec * 7 + idx);
        }
      });
    }

    function updatePacketsAndFX(snap, info, nowSec) {
      dataPacket.group.visible = false;
      ctlosPacket.group.visible = false;
      peerLldpPacket.group.visible = false;
      shards.forEach(s => { s.visible = false; });
      shockRing.visible = false;
      replayBeam.visible = false;
      copyGhost.visible = false;

      const p = Math.max(0, Math.min(1, snap.progress));
      const reverse = snap.reverse;
      const dir = reverse ? -1 : 1;
      const z = (reverse ? -1 : 1) * currentRailZ;
      const startX = -dir * (currentPortX - 2.3);
      const endX = dir * (currentPortX - 2.3);
      const senderPort = ports[snap.simulation?.sender || (reverse ? 'B' : 'A')];

      // 1. Operational Ready pulse (Negotiation final step)
      if (info.isOperationalStep) {
        shockRing.visible = true;
        shockRing.position.set(0, 0.8, 0);
        shockRing.rotation.set(Math.PI / 2, 0, 0);
        const s = 1.2 + ((nowSec * 1.4) % 1) * 5.0;
        shockRing.scale.setScalar(s);
        shockRing.material.color.setHex(COLORS.ack);
        shockRing.material.opacity = Math.max(0, 0.75 * (1 - ((nowSec * 1.4) % 1)));
        return null;
      }

      // 2. Local RX INIT processing step (init scenario step 1)
      if (info.isInitRxLocal) {
        shockRing.visible = true;
        shockRing.position.set(currentPortX - 2.35, 0.45, currentRailZ);
        shockRing.rotation.set(0, Math.PI / 2, 0);
        const phase = (nowSec * 1.6) % 1;
        shockRing.scale.setScalar(0.8 + phase * 1.4);
        shockRing.material.color.setHex(COLORS.init);
        shockRing.material.opacity = 0.85 * (1 - phase);
        return null;
      }

      // 3. Simultaneous bidirectional LLDP exchange in `lldp` register preset
      if (info.isLldpSim) {
        const configureLldp = (pkt, direction, hasTlv, label) => {
          pkt.group.visible = true;
          const x0 = -direction * (currentPortX - 2.3);
          const x1 = direction * (currentPortX - 2.3);
          const x = x0 + (x1 - x0) * p;
          const y = 3.9 + Math.sin(p * Math.PI) * 1.1;
          pkt.group.position.set(x, y, direction > 0 ? 1.05 : -1.05);
          pkt.group.rotation.set(0, direction > 0 ? 0 : Math.PI, 0);
          pkt.bodyMat.color.setHex(COLORS.lldp);
          pkt.bodyMat.emissive.setHex(COLORS.lldp);
          pkt.preMat.color.setHex(COLORS.bypass);
          pkt.preMat.emissive.setHex(COLORS.bypass);
          pkt.fcsMat.color.setHex(COLORS.lldp);
          pkt.tlvCrest.visible = hasTlv;
          pkt.auraMat.opacity = 0;
          pkt.topMat.map = makeBadgeTexture(label, '#312e81', '#ffffff', '#eab308');
          pkt.topMat.needsUpdate = true;
        };
        const aNoTlv = (snap.note || '').includes('A 无 UE');
        const bNoTlv = (snap.note || '').includes('B 无 UE');
        configureLldp(dataPacket, 1, !aNoTlv, 'LLDP A→B');
        configureLldp(peerLldpPacket, -1, !bNoTlv, 'LLDP B→A');
        return dataPacket.group.position;
      }

      // 4. Local FLUSH / BLOCK / DISCARD upper-layer frame handling (not on wire)
      if (info.upperFrame && !snap.simulation?.wire) {
        const pkt = dataPacket;
        pkt.group.visible = true;
        const portX = senderPort.group.position.x + senderPort.sign * -0.45;
        const portZ = senderPort.txZ * currentRailZ;
        const isDiscard = info.upperFrame === 'DISCARD';
        const col = isDiscard ? COLORS.bad : COLORS.warn;
        const y = isDiscard ? (3.2 - p * 1.35) : (2.75 + Math.sin(nowSec * 6) * 0.14);
        pkt.group.position.set(portX, y, portZ);
        pkt.group.rotation.set(0, senderPort.sign < 0 ? 0 : Math.PI, isDiscard ? p * 0.55 : 0);
        pkt.bodyMat.color.setHex(col);
        pkt.bodyMat.emissive.setHex(col);
        pkt.preMat.color.setHex(COLORS.bypass);
        pkt.fcsMat.color.setHex(col);
        pkt.tlvCrest.visible = false;
        pkt.auraMat.color.setHex(col);
        pkt.auraMat.opacity = 0.5;
        pkt.topMat.map = makeBadgeTexture(info.upperFrame, isDiscard ? '#991b1b' : '#92400e', '#ffffff', null);
        pkt.topMat.needsUpdate = true;

        if (isDiscard && p > 0.45) {
          const bp = (p - 0.45) / 0.55;
          shards.forEach(s => {
            s.visible = true;
            s.material.color.setHex(COLORS.bad);
            s.material.opacity = Math.max(0, 1 - bp);
            s.position.set(portX + s.userData.vx * bp * 0.8, 2.2 + s.userData.vy * bp * 0.6, portZ + s.userData.vz * bp * 0.8);
          });
        }
        return pkt.group.position;
      }

      if (!info.hasWire) {
        // Local state transition pulses (e.g., FLUSH purge, 进入 REPLAY, 收到 NACK)
        if (info.isFlush) {
          const px = senderPort.group.position.x + senderPort.sign * 0.45;
          const pz = senderPort.txZ * currentRailZ;
          shards.forEach(s => {
            s.visible = true;
            s.material.color.setHex(COLORS.bad);
            const bp = (nowSec * 1.3) % 1;
            s.material.opacity = Math.max(0, 0.9 * (1 - bp));
            s.position.set(px + s.userData.vx * bp * 1.1, 1.4 + s.userData.vy * bp * 0.9, pz + s.userData.vz * bp * 1.1);
          });
        }
        return null;
      }

      // 5. Active Wire Signal: CtlOS Capsule vs Data/LLDP Frame
      const isLost = snap.isLost;
      const lossFrac = 0.5;
      const effectiveP = isLost ? Math.min(p, lossFrac) : Math.min(p, 0.92);
      const x = startX + (endX - startX) * effectiveP;
      let y = 0.55 + Math.sin((effectiveP / 0.92) * Math.PI) * 0.28;
      let zPos = z;
      let rotZ = 0;

      // Trajectory refinements matching UE 1.1 protocol behavior:
      // A) Replay launch from TX Replay Buffer slot (p: 0..0.28)
      if (info.isReplay && p < 0.28) {
        const slot = senderPort.bufferSlots.find(s => s.seq !== null && String(s.seq) === String(snap.seq)) || senderPort.bufferSlots[0];
        if (slot) {
          const sx = senderPort.group.position.x + slot.mesh.position.x;
          const sy = slot.mesh.position.y;
          const sz = slot.mesh.position.z;
          const v0 = new T.Vector3(sx, sy, sz);
          const v1 = new T.Vector3(startX, 0.55, z);
          const dist = v0.distanceTo(v1);
          replayBeam.visible = true;
          replayBeam.position.copy(v0).lerp(v1, 0.5);
          replayBeam.scale.set(1, dist, 1);
          replayBeam.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), v1.clone().sub(v0).normalize());
          beamMat.opacity = 0.78 * (1 - p / 0.28);
        }
      }

      // B) Copy-to-Buffer ghost when sending a fresh LLR-eligible frame (p: 0..0.35)
      if (!info.isCtlOS && !info.isReplay && !info.isBypass && !info.isNegotiationPreset && p < 0.35) {
        const slotIdx = Math.max(0, Math.min(MAX_BUFFER_SLOTS - 1, (snap.bufferItems?.length || 1) - 1));
        const slot = senderPort.bufferSlots[slotIdx];
        if (slot) {
          const cp = p / 0.35;
          const txOrigin = new T.Vector3(senderPort.group.position.x + senderPort.sign * -0.45, 2.5, z);
          const slotPos = new T.Vector3(senderPort.group.position.x + slot.mesh.position.x, slot.mesh.position.y, slot.mesh.position.z);
          copyGhost.visible = true;
          copyGhost.position.lerpVectors(txOrigin, slotPos, cp * cp * (3 - 2 * cp));
          copyGhost.material.opacity = 0.78 * (1 - cp * 0.45);
        }
      }

      // C) BEST_EFFORT / LLR-ineligible bypass arc at departure
      if (info.isBypass && p < 0.16) {
        zPos = z + Math.sign(z) * Math.sin((p / 0.16) * Math.PI) * 0.95;
        y += Math.sin((p / 0.16) * Math.PI) * 0.85;
      }

      // D) RX Arrival Choreography (p > 0.80, when not lost on link)
      if (!isLost && p > 0.80) {
        const ap = Math.min(1, (p - 0.80) / 0.20);
        if (info.isDiscardedAtRx) {
          // Deflect & drop downward at RX Sequence Gate / FCS check!
          y = 0.55 - ap * 1.45;
          rotZ = -dir * ap * 0.65;
          const sp = p >= 0.99 ? ((nowSec * 1.2) % 1) : ap;
          shards.forEach(s => {
            s.visible = true;
            s.material.color.setHex(info.isDuplicate ? COLORS.warn : COLORS.bad);
            s.material.opacity = Math.max(0, 0.9 * (1 - sp));
            s.position.set(x + s.userData.vx * sp * 0.8, 0.3 + s.userData.vy * sp * 0.7, z + s.userData.vz * sp * 0.8);
          });
        } else if (!info.isCtlOS && !info.isNegotiationPreset) {
          // Accepted frame rises cleanly toward RX MAC Client!
          y = 0.55 + ap * 1.45;
          const rp = p >= 0.99 ? ((nowSec * 1.1) % 1) : ap;
          shockRing.visible = true;
          shockRing.position.set(endX, 0.45, z);
          shockRing.rotation.set(0, Math.PI / 2, 0);
          shockRing.scale.setScalar(0.85 + rp * 1.15);
          shockRing.material.color.setHex(info.isPoisoned ? COLORS.poisoned : COLORS.ack);
          shockRing.material.opacity = 0.82 * (1 - rp);
        } else if (info.isCtlOS) {
          // CtlOS arrival ring at target port
          const rp = p >= 0.99 ? ((nowSec * 1.2) % 1) : ap;
          shockRing.visible = true;
          shockRing.position.set(endX, 0.55, z);
          shockRing.rotation.set(0, Math.PI / 2, 0);
          shockRing.scale.setScalar(0.8 + rp * 1.5);
          const ringCol = snap.type === 1 ? COLORS.ack : snap.type === 2 ? COLORS.nack : snap.type === 4 ? COLORS.echo : COLORS.init;
          shockRing.material.color.setHex(ringCol);
          shockRing.material.opacity = 0.88 * (1 - rp);
        }
      }

      // E) Mid-Link Loss Explosion FX (when isLost && p >= lossFrac; pulses cleanly when settled at p=1)
      if (isLost && p >= lossFrac) {
        const lp = p >= 0.99 ? ((nowSec * 1.15) % 1) : Math.min(1, (p - lossFrac) / (1 - lossFrac));
        shards.forEach(s => {
          s.visible = true;
          s.material.color.setHex(COLORS.bad);
          s.material.opacity = Math.max(0, 0.95 * (1 - lp));
          s.position.set(x + s.userData.vx * lp * 1.35, y + s.userData.vy * lp * 1.15, z + s.userData.vz * lp * 1.35);
          s.rotation.set(lp * 5, lp * 3.5, 0);
        });
        shockRing.visible = true;
        shockRing.position.set(x, y, z);
        shockRing.rotation.set(0, Math.PI / 2, 0);
        shockRing.scale.setScalar(0.8 + lp * 2.4);
        shockRing.material.color.setHex(COLORS.bad);
        shockRing.material.opacity = Math.max(0, 0.92 * (1 - lp));
        rotZ = -dir * 0.25 * Math.sin(nowSec * 8);
      }

      // Render chosen 3D packet mesh (CtlOS capsule vs Ethernet/LLR/LLDP frame)
      if (info.isCtlOS) {
        const cap = ctlosPacket;
        cap.group.visible = true;
        const cColor = (isLost && p >= lossFrac) ? COLORS.bad
          : info.isCbfcCf ? COLORS.cbfc
          : snap.type === 1 ? COLORS.ack
          : snap.type === 2 ? COLORS.nack
          : snap.type === 4 ? COLORS.echo
          : COLORS.init;
        const badgeName = (isLost && p >= lossFrac) ? 'LOST'
          : info.isCbfcCf ? 'CF_Upd'
          : snap.type === 1 ? 'ACK ' + snap.seq
          : snap.type === 2 ? 'NACK ' + snap.seq
          : snap.type === 4 ? 'ECHO'
          : 'INIT';
        const bgMap = { 1: '#15803d', 2: '#c2410c', 3: '#0369a1', 4: '#0f766e' };
        cap.coreMat.color.setHex(cColor);
        cap.coreMat.emissive.setHex(cColor);
        cap.collar.material.emissive.setHex(cColor);
        cap.nose.material.emissive.setHex(cColor);
        cap.pulseRing.material.color.setHex(cColor);
        cap.pulseRing.scale.setScalar(1 + 0.18 * Math.sin(nowSec * 9));
        cap.topMat.map = makeBadgeTexture(badgeName, (isLost && p >= lossFrac) ? '#991b1b' : info.isCbfcCf ? '#854d0e' : (bgMap[snap.type] || '#0369a1'), '#ffffff', null);
        cap.topMat.needsUpdate = true;

        cap.group.position.set(x, y, zPos);
        cap.group.rotation.set(0, dir > 0 ? 0 : Math.PI, rotZ);
        return new T.Vector3(x, y, zPos);
      }

      // Data / LLDP / Bypass Frame
      const pkt = dataPacket;
      pkt.group.visible = true;

      let bodyColor = COLORS.data;
      let preColor = COLORS.preamble;
      let fcsColor = COLORS.ack;
      let auraColor = 0x000000;
      let auraOpacity = 0;
      let topLabel = 'SEQ ' + snap.seq;
      let topBg = '#0f6a52';

      if (info.isNegotiationPreset) {
        bodyColor = COLORS.lldp;
        preColor = COLORS.bypass;
        fcsColor = COLORS.lldp;
        topLabel = snap.signalName.includes('无 UE') ? 'LLDP' : 'LLDP · UE';
        topBg = '#312e81';
      } else if (info.isBypass) {
        bodyColor = COLORS.bypass;
        preColor = 0x94a3b8;
        fcsColor = COLORS.bypass;
        topLabel = info.isTypeA ? 'TYPE A' : 'STD ETH';
        topBg = '#334155';
      } else if (info.isCbfcCc) {
        bodyColor = COLORS.lldp;
        preColor = COLORS.preamble;
        fcsColor = COLORS.ack;
        topLabel = 'CC_Upd';
        topBg = '#4338ca';
      } else if (info.isReplay) {
        bodyColor = COLORS.replay;
        preColor = COLORS.preamble;
        fcsColor = COLORS.ack;
        auraColor = COLORS.replay;
        auraOpacity = 0.55;
        topLabel = 'REPLAY ' + snap.seq;
        topBg = '#5b21b6';
      }

      if (info.isBadFcs) {
        fcsColor = COLORS.bad;
        auraColor = COLORS.bad;
        auraOpacity = 0.65;
        topLabel = 'BAD FCS';
        topBg = '#991b1b';
      } else if (info.isPoisoned) {
        fcsColor = COLORS.poisoned;
        auraColor = COLORS.poisoned;
        auraOpacity = 0.65;
        topLabel = 'POISONED';
        topBg = '#86198f';
      } else if (isLost && p >= lossFrac - 0.06) {
        bodyColor = COLORS.bad;
        fcsColor = COLORS.bad;
      }

      pkt.bodyMat.color.setHex(bodyColor);
      pkt.bodyMat.emissive.setHex(bodyColor);
      pkt.preMat.color.setHex(preColor);
      pkt.preMat.emissive.setHex(preColor);
      pkt.fcsMat.color.setHex(fcsColor);
      pkt.fcsMat.emissive.setHex(fcsColor);
      pkt.auraMat.color.setHex(auraColor);
      pkt.auraMat.opacity = auraOpacity;
      pkt.tlvCrest.visible = info.isNegotiationPreset && !snap.signalName.includes('无 UE');
      pkt.topMat.map = makeBadgeTexture(topLabel, topBg, '#ffffff', info.isBypass ? null : '#38bdf8');
      pkt.topMat.needsUpdate = true;

      // In LLDP scenarios, elevate slightly toward LLDP management pods
      const yFinal = info.isNegotiationPreset ? (y + 2.75) : y;
      pkt.group.position.set(x, yFinal, zPos);
      pkt.group.rotation.set(0, dir > 0 ? 0 : Math.PI, rotZ);
      return new T.Vector3(x, yFinal, zPos);
    }

    function projectToHost(worldPos) {
      const v = worldPos.clone().project(camera);
      const visible = v.z >= -1 && v.z <= 1 && Math.abs(v.x) <= 1.06 && Math.abs(v.y) <= 1.06;
      return { x: (v.x * 0.5 + 0.5) * 100, y: (0.5 - v.y * 0.5) * 100, ndcY: v.y, visible };
    }

    function updateOverlays(snap, info, signalPos) {
      const selection = visibleStages[currentViewMode];

      // 1. Project stage hop labels
      stageModules.forEach(({ mesh, label, reverse }) => {
        if (!mesh.visible || label.hidden) return;
        const yOff = reverse ? 0.62 : -0.45;
        const pt = projectToHost(mesh.position.clone().add(new T.Vector3(0, yOff, 0)));
        label.hidden = !pt.visible;
        if (pt.visible) {
          label.style.left = pt.x.toFixed(2) + '%';
          label.style.top = pt.y.toFixed(2) + '%';
        }
      });

      // 2. Project clean center channel axis labels in endpoint mode (main/all already label 物理链路)
      const channelAnchors = currentViewMode === 'endpoint' ? {
        1: new T.Vector3(0, -1.35, currentRailZ + 1.55),
        4: new T.Vector3(0, 1.35, -currentRailZ - 1.55)
      } : {};
      host.querySelectorAll('.llr-labels b').forEach((el, i) => {
        const anchor = channelAnchors[i];
        if (!anchor) { el.hidden = true; return; }
        const pt = projectToHost(anchor);
        el.hidden = !pt.visible;
        if (pt.visible) {
          el.style.left = pt.x.toFixed(2) + '%';
          el.style.top = pt.y.toFixed(2) + '%';
        }
      });

      // 3. Project 3D Architecture HUD Tags (Replay Buffer, RX Sequence Gate, LLDP, PCS Alert)
      const sender = snap.simulation?.sender || 'A';
      const receiver = sender === 'A' ? 'B' : 'A';
      const bufItemsA = snap.portBuffers?.A?.current || (sender === 'A' ? (snap.bufferItems || []) : []);
      const bufItemsB = snap.portBuffers?.B?.current || (sender === 'B' ? (snap.bufferItems || []) : []);
      const showBufA = !info.isNegotiationPreset && (sender === 'A' || bufItemsA.length > 0 || (snap.portStates?.A?.tx && snap.portStates.A.tx !== '—'));
      const showBufB = !info.isNegotiationPreset && (sender === 'B' || bufItemsB.length > 0 || (snap.portStates?.B?.tx && snap.portStates.B.tx !== '—'));

      const placeTag = (el, show, worldPos, text, alertCls) => {
        if (!show) { el.hidden = true; return; }
        const pt = projectToHost(worldPos);
        el.hidden = !pt.visible;
        if (!pt.visible) return;
        if (el.textContent !== text) el.textContent = text;
        el.classList.toggle('is-alert', Boolean(alertCls));
        el.style.setProperty('--tag-x', pt.x.toFixed(2) + '%');
        el.style.top = pt.y.toFixed(2) + '%';
      };

      const fmtBuf = list => list.length
        ? '重放缓冲 [' + list.slice(0, 4).join(', ') + (list.length > 4 ? '…' : '') + ']'
        : '重放缓冲 · 空';
      placeTag(hudTags.bufA, showBufA, new T.Vector3(-currentPortX + 0.4, 5.45, currentRailZ), fmtBuf(bufItemsA), snap.portStates?.A?.tx === 'REPLAY' || snap.portStates?.A?.tx === 'FLUSH');
      placeTag(hudTags.bufB, showBufB, new T.Vector3(currentPortX - 0.4, 5.45, -currentRailZ), fmtBuf(bufItemsB), snap.portStates?.B?.tx === 'REPLAY' || snap.portStates?.B?.tx === 'FLUSH');

      const rxStateB = snap.portStates?.B?.rx || '—';
      const rxStateA = snap.portStates?.A?.rx || '—';
      const rxDiscardB = rxStateB === 'NACK_SENT' || rxStateB === 'SEND_NACK';
      const rxDiscardA = rxStateA === 'NACK_SENT' || rxStateA === 'SEND_NACK';
      const expB = snap.portExpected?.B;
      const expA = snap.portExpected?.A;
      const rxTextB = (rxDiscardB ? '丢弃窗口 · ' : 'RX 序号门 · ') + (expB !== undefined ? 'next=' + expB : (receiver === 'B' ? snap.rxLabel : rxStateB));
      const rxTextA = (rxDiscardA ? '丢弃窗口 · ' : 'RX 序号门 · ') + (expA !== undefined ? 'next=' + expA : (receiver === 'A' ? snap.rxLabel : rxStateA));
      placeTag(hudTags.rxB, !info.isNegotiationPreset && (receiver === 'B' || rxStateB !== '—'), new T.Vector3(currentPortX - 0.6, 5.45, currentRailZ), rxTextB, rxDiscardB);
      placeTag(hudTags.rxA, !info.isNegotiationPreset && (receiver === 'A' || rxStateA !== '—'), new T.Vector3(-currentPortX + 0.6, 5.45, -currentRailZ), rxTextA, rxDiscardA);

      // LLDP negotiation status tags above ports
      const showLldpTags = info.isNegotiationPreset || info.isLldpSim;
      placeTag(hudTags.lldpA, showLldpTags, new T.Vector3(-currentPortX + 0.5, 5.45, 0), 'A · ' + (snap.txLabel || 'LLDP'), false);
      placeTag(hudTags.lldpB, showLldpTags, new T.Vector3(currentPortX - 0.5, 5.45, 0), 'B · ' + (snap.rxLabel || 'LLDP'), false);

      // Center Link Alert Tag (PCS LOS / Operational / In-Frame CtlOS / Loss) in open upper-center sky
      let linkAlert = '';
      if (info.isPcsDown) linkAlert = '⚠ PCS_status = FALSE · 链路失锁';
      else if (info.isOperationalStep) linkAlert = '✓ 双向 LLR 已协商启用 · Operational';
      else if (snap.simulation?.inFrame && info.isCtlOS) linkAlert = '⚡ 8B CtlOS 帧内抢占插入（>256 B）';
      else if (snap.isLost && snap.progress >= 0.48) linkAlert = '✕ 物理链路丢包';
      placeTag(hudTags.link, Boolean(linkAlert), new T.Vector3(0, 5.25, 0), linkAlert, info.isPcsDown || snap.isLost);

      // 4. Floating Packet Callout (#llr-packet-callout)
      const callout = get('packet-callout');
      if (!callout) return;
      if (!signalPos) {
        callout.hidden = true;
        return;
      }
      const pt = projectToHost(signalPos);
      callout.hidden = !pt.visible;
      if (callout.hidden) return;

      const summaries = snap.summaries || [];
      const reverse = snap.reverse;
      const dir = reverse ? -1 : 1;
      const span = Math.max(4, (currentPortX - 2.3) * 2);
      const travel = Math.max(0, Math.min(1, (signalPos.x * dir + span / 2) / span));
      const stageList = selection || stages;
      const slot = Math.min(stageList.length - 1, Math.floor(travel * (stageList.length - 1) + 1e-6));
      const stage = selection ? selection[slot] : slot;
      const preview = summaries[visibleStages.main.indexOf(stage)];

      let formatText = stages[stage][0] + ' · ' + wireFormats[stage];
      if (currentViewMode === 'endpoint') {
        formatText = travel >= 0.85 ? '接收处理 · ' + (summaries[summaries.length - 1] || '') : '发送处理 · ' + (summaries[0] || '');
      } else if (preview) {
        formatText = stages[stage][0] + ' · ' + preview;
      }
      if (snap.isLost && snap.progress >= 0.48) {
        formatText = info.isCtlOS ? 'CtlOS 在物理链路丢失' : 'LLR 帧在物理链路丢失';
      }
      if (snap.simulation?.rxResult && travel >= 0.85) {
        formatText = 'RX 判定 · ' + snap.simulation.rxResult;
      }
      if (info.upperFrame) {
        formatText = snap.policyText[info.upperFrame] || info.upperFrame;
        if (info.upperFrame === 'BEST_EFFORT' && !snap.simulation?.wire) formatText += ' · PCS 未锁定';
      }

      const kind = info.isBadFcs || (snap.isLost && snap.progress >= 0.48) ? 'bad'
        : info.isPoisoned ? 'poisoned'
        : info.isReplay ? 'replay'
        : snap.type === 1 ? 'ack'
        : snap.type === 2 ? 'nack'
        : snap.type >= 3 ? 'init'
        : info.isNegotiationPreset || info.isLldpSim ? 'lldp'
        : info.isBypass ? 'bypass'
        : 'data';
      callout.dataset.kind = kind;

      const titleEl = get('packet-name');
      const detailEl = get('packet-format');
      const seqEl = get('packet-seq');
      if (titleEl && titleEl.textContent !== snap.signalName) titleEl.textContent = snap.signalName;
      if (detailEl && detailEl.textContent !== formatText) detailEl.textContent = formatText;
      const seqText = (info.isNegotiationPreset || info.isLldpSim || info.upperFrame) ? '' : (snap.sequenceText || '');
      if (seqEl && seqEl.textContent !== seqText) seqEl.textContent = seqText;

      callout.style.setProperty('--llr-packet-x', pt.x.toFixed(2) + '%');
      callout.style.top = pt.y.toFixed(2) + '%';
      callout.classList.toggle('llr-packet-below', pt.ndcY > 0.58);
    }

    function syncThemeIfChanged() {
      const bg = css('--scene-bg') || '#eef1f5';
      if (bg.toLowerCase() === (theme.bg || '').toLowerCase()) return;
      readTheme();
      scene.background.set(theme.bg);
      renderer.setClearColor(new T.Color(theme.bg), 1);
      themedEdges.forEach(mat => mat.color.set(theme.edge));
      themedPanels.forEach(item => item.mat.color.copy(mixColor(theme.box, item.accent, item.amount)));
      if (gridHelper) {
        scene.remove(gridHelper);
        gridHelper.geometry.dispose();
        gridHelper.material.dispose();
        gridHelper = new T.GridHelper(96, 48, theme.rule, theme.rule);
        gridHelper.position.set(0, -2.35, 0);
        gridHelper.scale.z = 0.28;
        gridHelper.material.transparent = true;
        gridHelper.material.opacity = 0.28;
        scene.add(gridHelper);
      }
    }

    function renderNow(nowMs = performance.now()) {
      if (panel.hidden || !host.clientWidth || !host.clientHeight) return;
      syncThemeIfChanged();
      if (camAnim && controls) {
        const t = Math.min(1, (nowMs - camAnim.start) / camAnim.duration);
        const ease = t * t * (3 - 2 * t);
        camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, ease);
        controls.target.lerpVectors(camAnim.fromTarget, camAnim.toTarget, ease);
        updatingControls = true;
        controls.update();
        updatingControls = false;
        updateScaleReadout();
        if (t >= 1) camAnim = null;
      } else if (controls && controls.enableDamping) {
        updatingControls = true;
        controls.update();
        updatingControls = false;
      }

      if (lastSnapshot) {
        const nowSec = nowMs * 0.001;
        const info = classifyStep(lastSnapshot);
        updatePortVisuals(lastSnapshot, info, nowSec);
        updateChannelsAndStages(lastSnapshot, info, nowSec);
        const sigPos = updatePacketsAndFX(lastSnapshot, info, nowSec);
        renderer.render(scene, camera);
        updateOverlays(lastSnapshot, info, sigPos);
      } else {
        renderer.render(scene, camera);
      }
    }

    // Ambient animation loop (keeps waveguides, beacons, and camera damping alive while panel visible)
    let rafId = 0;
    function ambientLoop(nowMs) {
      if (panel.hidden || document.hidden) {
        rafId = 0;
        return;
      }
      renderNow(nowMs);
      rafId = requestAnimationFrame(ambientLoop);
    }

    function ensureLoop() {
      if (rafId || panel.hidden || document.hidden) return;
      rafId = requestAnimationFrame(ambientLoop);
    }

    function stopLoop() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function resize() {
      if (panel.hidden) return;
      const w = host.clientWidth, h = host.clientHeight;
      if (!w || !h) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      if (!hasInitialFrame) {
        hasInitialFrame = true;
        setCameraPreset('iso', true);
      } else {
        renderNow();
      }
    }

    new ResizeObserver(resize).observe(host);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopLoop();
      else if (!panel.hidden) ensureLoop();
    });

    // Initial setup
    applyLayout(get('view-mode')?.value || 'endpoint');
    setCameraPreset('iso', true);
    resize();
    if (!panel.hidden) ensureLoop();

    return {
      update(snapshot) {
        const nextMode = snapshot.viewMode || 'endpoint';
        const modeChanged = nextMode !== currentViewMode;
        lastSnapshot = snapshot;
        if (modeChanged) {
          applyLayout(nextMode);
          setCameraPreset('iso', false);
        }
        renderNow();
        ensureLoop();
      },
      setViewMode(mode) {
        applyLayout(mode);
        setCameraPreset('iso', false);
      },
      setCameraPreset(preset) {
        setCameraPreset(preset, false);
      },
      zoomBy,
      resize,
      setActive(active) {
        if (active) {
          resize();
          ensureLoop();
        } else {
          stopLoop();
        }
      }
    };
  }

  root.LLRScene = { create };
})(window);
