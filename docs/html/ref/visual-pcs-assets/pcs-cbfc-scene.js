/* UE 1.1 Credit-Based Flow Control (CBFC) interactive 3D visualization scene.
 * Follows UE Specification 1.1 §5.2 (CBFC accounting, CF_Update 8B CtlOS,
 * CC_Update 64B MAC frame, LLDP CBFC TLV handshake/removal, LLR discard window).
 */
(() => {
  'use strict';
  const host = document.getElementById('cb-world');
  const panel = document.getElementById('lab-cbfc');
  if (!host || !panel || !window.THREE) return;
  const T = window.THREE;
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  const AX = -9.6;
  const BX = 9.6;
  const RAIL_Z = 2.65;
  const FB_Z = -2.65;

  const COLORS = {
    portA: 0x2f80c8,
    portB: 0x278a5b,
    data: 0x2596d1,
    be: 0x64748b,
    cf: 0x22c55e,
    cfMax: 0xeab308,
    cc: 0x8b5cf6,
    lldp: 0x4f46e5,
    tlv: 0xeab308,
    warn: 0xe2a41f,
    nack: 0xf97316,
    bad: 0xd9383a,
    good: 0x2f8a4c,
    link: 0x62748c
  };

  let renderer, scene, camera, controls, ready = false;
  let theme = {}, themedEdges = [], themedPanels = [], gridHelper = null;
  let senderPort, receiverPort, fwdChannel, revChannel;
  let dataPacket, ctlosPacket, lldpPacket;
  let shards = [], shockRing, drainGhost, creditBeam, creditBeamMat;
  let labelHost, tags = {}, packetLabel;

  let pending = null, state = null;
  let flyState = null; // { kind, dir, text, lostAt, dropAt, bypass, start, duration, progress }
  let rafId = 0, camAnim = null, updatingControls = false, hasInitialFrame = false;
  let baseDistance = 28;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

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

  function readTheme() {
    theme = {
      bg: css('--scene-bg') || '#eef1f5',
      panel: css('--panel') || '#ffffff',
      ink: css('--ink') || '#18202b',
      muted: css('--muted') || '#687384',
      rule: css('--rule') || '#d5dbe3',
      box: css('--scene-box') || '#dde3eb',
      edge: css('--scene-edge') || '#8592a5',
      am: css('--am') || '#e2a41f',
      good: css('--good') || '#2f8a4c',
      bad: css('--bad') || '#cc2936'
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
    if (opts.tintWithBox) themedPanels.push({ mat, accent: opts.tintWithBox, amount: opts.tintAmount || 0.25 });
    parent.add(mesh);
    return mesh;
  }

  // ===========================================================================
  // 1. PORT ARCHITECTURES (Port A Sender & Port B Receiver — UE 1.1 §5.2)
  // ===========================================================================
  function buildSenderPort() {
    const grp = new T.Group();
    grp.position.set(AX, 0, 0);
    scene.add(grp);

    const chassis = addBox(grp, 5.8, 0.55, 8.2, mix(theme.box, COLORS.portA, 0.22).getHex(), { tintWithBox: COLORS.portA, tintAmount: 0.22 });
    chassis.position.set(0, -1.95, 0);
    chassis.userData = { focus: 'A' };

    const backplate = addBox(grp, 0.95, 4.9, 7.8, mix(theme.box, COLORS.portA, 0.34).getHex(), { tintWithBox: COLORS.portA, tintAmount: 0.34 });
    backplate.position.set(-2.3, 0.7, 0);
    backplate.userData = { focus: 'A' };

    const deck = addBox(grp, 4.4, 0.6, 7.2, mix(theme.box, COLORS.portA, 0.28).getHex(), { tintWithBox: COLORS.portA, tintAmount: 0.28 });
    deck.position.set(-0.2, 3.35, 0);
    deck.userData = { focus: 'A' };

    const headerPlate = new T.Mesh(
      new T.PlaneGeometry(3.2, 1.0),
      new T.MeshBasicMaterial({ map: makeBadgeTexture('A · SENDER', '#1d568a', '#ffffff', '#60a5fa') })
    );
    headerPlate.rotation.x = -Math.PI / 2;
    headerPlate.position.set(-0.2, 3.68, 0);
    grp.add(headerPlate);

    // LLDP CBFC TLV Pod + RTS status LED
    const lldpPod = addBox(grp, 1.45, 0.5, 1.45, mix(theme.box, COLORS.lldp, 0.35).getHex(), { edgeColor: COLORS.lldp, edgeOpacity: 0.75 });
    lldpPod.position.set(1.05, 3.95, 0);
    const lldpRing = new T.Mesh(
      new T.TorusGeometry(0.55, 0.08, 10, 24),
      new T.MeshBasicMaterial({ color: COLORS.tlv, transparent: true, opacity: 0.14 })
    );
    lldpRing.rotation.x = Math.PI / 2;
    lldpRing.position.set(1.05, 4.25, 0);
    grp.add(lldpRing);

    const rtsLed = new T.Mesh(
      new T.CylinderGeometry(0.26, 0.26, 0.2, 16),
      new T.MeshLambertMaterial({ color: COLORS.be, emissive: COLORS.be, emissiveIntensity: 0.25 })
    );
    rtsLed.position.set(1.05, 4.24, 0);
    grp.add(rtsLed);

    // VC Transmit Queue Rack (4 slots on +Z front)
    const queueFrame = addBox(grp, 2.35, 2.45, 1.65, mix(theme.box, COLORS.data, 0.12).getHex(), { opacity: 0.18, edgeColor: COLORS.portA, edgeOpacity: 0.6 });
    queueFrame.position.set(-0.2, 1.15, RAIL_Z);
    const queueSlots = [];
    for (let i = 0; i < 4; i++) {
      const slot = addBox(grp, 1.9, 0.38, 1.18, theme.box, { opacity: 0.15, edgeOpacity: 0.45 });
      slot.position.set(-0.2, 0.35 + i * 0.52, RAIL_Z);
      const decalMat = new T.MeshBasicMaterial({ transparent: true, opacity: 0 });
      const decal = new T.Mesh(new T.PlaneGeometry(1.6, 0.28), decalMat);
      decal.position.set(0, 0, 0.6);
      slot.add(decal);
      queueSlots.push({ mesh: slot, decalMat, baseY: 0.35 + i * 0.52 });
    }

    // Credit Admission Gate Portal (S_VC_CU + pktCredits <= S_VC_CL / S_P_CL)
    const admPortal = new T.Mesh(
      new T.TorusGeometry(1.08, 0.11, 12, 28),
      new T.MeshLambertMaterial({ color: COLORS.good, emissive: COLORS.good, emissiveIntensity: 0.28 })
    );
    admPortal.rotation.y = Math.PI / 2;
    admPortal.position.set(2.25, 0.45, RAIL_Z);
    grp.add(admPortal);

    // Backpressure Shield across admission gate when credit exhausted or VC not lossless
    const blockShield = new T.Mesh(
      new T.CircleGeometry(1.0, 24),
      new T.MeshBasicMaterial({ color: COLORS.warn, transparent: true, opacity: 0, side: T.DoubleSide, depthWrite: false })
    );
    blockShield.rotation.y = Math.PI / 2;
    blockShield.position.set(2.25, 0.45, RAIL_Z);
    grp.add(blockShield);

    // Best-Effort Bypass Conduit (UE 1.1 §5.2.5.6.1: bypasses credit check!)
    const bypassCurve = new T.CatmullRomCurve3([
      new T.Vector3(0.4, 3.05, RAIL_Z),
      new T.Vector3(1.5, 2.25, RAIL_Z + 1.25),
      new T.Vector3(2.2, 0.95, RAIL_Z + 1.25),
      new T.Vector3(2.55, 0.55, RAIL_Z)
    ]);
    const bypassTube = new T.Mesh(
      new T.TubeGeometry(bypassCurve, 20, 0.085, 8, false),
      new T.MeshLambertMaterial({ color: COLORS.be, transparent: true, opacity: 0.26, emissive: COLORS.be, emissiveIntensity: 0 })
    );
    grp.add(bypassTube);

    // Per-VC Credit Accounting Tower (8 vertical blocks on -Z / side of Sender)
    const vcCreditFrame = addBox(grp, 1.35, 3.2, 1.55, mix(theme.box, COLORS.good, 0.1).getHex(), { opacity: 0.16, edgeColor: COLORS.good, edgeOpacity: 0.55 });
    vcCreditFrame.position.set(0.15, 0.25, FB_Z);
    const creditSegs = [];
    for (let i = 0; i < 8; i++) {
      const seg = addBox(grp, 0.92, 0.28, 1.1, COLORS.good, { opacity: 0.92, edgeOpacity: 0.55 });
      const baseY = -1.08 + i * 0.36;
      seg.position.set(0.15, baseY, FB_Z);
      creditSegs.push({ mesh: seg, baseY });
    }

    // Shared Port Credit Pool Tower (visible in `port` TotalCredits mode)
    const portCreditGroup = new T.Group();
    portCreditGroup.position.set(-1.35, 0.25, FB_Z);
    grp.add(portCreditGroup);
    addBox(portCreditGroup, 0.95, 3.2, 1.2, mix(theme.box, COLORS.warn, 0.12).getHex(), { opacity: 0.18, edgeColor: COLORS.warn, edgeOpacity: 0.65 });
    const portSegs = [];
    for (let i = 0; i < 8; i++) {
      const seg = addBox(portCreditGroup, 0.64, 0.28, 0.86, COLORS.good, { opacity: 0.92, edgeOpacity: 0.5 });
      const baseY = -1.33 + i * 0.36;
      seg.position.set(0, baseY, 0);
      portSegs.push({ mesh: seg, baseY });
    }
    portCreditGroup.visible = false;

    // Feedback Intake Bus (CF_Update CtlOS → Credit Bank → Admission Gate)
    const fbBus = new T.Mesh(
      new T.BoxGeometry(0.24, 0.24, 4.6),
      new T.MeshLambertMaterial({ color: COLORS.cf, transparent: true, opacity: 0.25, emissive: COLORS.cf, emissiveIntensity: 0 })
    );
    fbBus.position.set(1.45, -0.85, 0);
    grp.add(fbBus);

    // CC_msg_timer micro-bar
    const ccTimerFill = new T.Mesh(
      new T.BoxGeometry(0.22, 1.8, 0.22),
      new T.MeshLambertMaterial({ color: COLORS.cc, emissive: COLORS.cc, emissiveIntensity: 0.35 })
    );
    ccTimerFill.position.set(-1.7, 0.2, 0.8);
    ccTimerFill.scale.y = 0.05;
    ccTimerFill.visible = false;
    grp.add(ccTimerFill);

    return {
      group: grp, chassis, backplate, deck, lldpPod, lldpRing, rtsLed,
      queueSlots, admPortal, blockShield, bypassTube,
      creditSegs, portCreditGroup, portSegs, fbBus, ccTimerFill
    };
  }

  function buildReceiverPort() {
    const grp = new T.Group();
    grp.position.set(BX, 0, 0);
    scene.add(grp);

    const chassis = addBox(grp, 5.8, 0.55, 8.2, mix(theme.box, COLORS.portB, 0.22).getHex(), { tintWithBox: COLORS.portB, tintAmount: 0.22 });
    chassis.position.set(0, -1.95, 0);
    chassis.userData = { focus: 'B' };

    const backplate = addBox(grp, 0.95, 4.9, 7.8, mix(theme.box, COLORS.portB, 0.34).getHex(), { tintWithBox: COLORS.portB, tintAmount: 0.34 });
    backplate.position.set(2.3, 0.7, 0);
    backplate.userData = { focus: 'B' };

    const deck = addBox(grp, 4.4, 0.6, 7.2, mix(theme.box, COLORS.portB, 0.28).getHex(), { tintWithBox: COLORS.portB, tintAmount: 0.28 });
    deck.position.set(0.2, 3.35, 0);
    deck.userData = { focus: 'B' };

    const headerPlate = new T.Mesh(
      new T.PlaneGeometry(3.3, 1.0),
      new T.MeshBasicMaterial({ map: makeBadgeTexture('B · RECEIVER', '#1c6342', '#ffffff', '#4ade80') })
    );
    headerPlate.rotation.x = -Math.PI / 2;
    headerPlate.position.set(0.2, 3.68, 0);
    grp.add(headerPlate);

    // LLDP CBFC TLV Pod + Want/RTR dual status LEDs
    const lldpPod = addBox(grp, 1.7, 0.5, 1.45, mix(theme.box, COLORS.lldp, 0.35).getHex(), { edgeColor: COLORS.lldp, edgeOpacity: 0.75 });
    lldpPod.position.set(-1.05, 3.95, 0);
    const lldpRing = new T.Mesh(
      new T.TorusGeometry(0.6, 0.08, 10, 24),
      new T.MeshBasicMaterial({ color: COLORS.tlv, transparent: true, opacity: 0.14 })
    );
    lldpRing.rotation.x = Math.PI / 2;
    lldpRing.position.set(-1.05, 4.25, 0);
    grp.add(lldpRing);

    const wantLed = new T.Mesh(
      new T.CylinderGeometry(0.2, 0.2, 0.2, 14),
      new T.MeshLambertMaterial({ color: COLORS.be, emissive: COLORS.be, emissiveIntensity: 0.2 })
    );
    wantLed.position.set(-1.38, 4.24, 0);
    grp.add(wantLed);

    const rtrLed = new T.Mesh(
      new T.CylinderGeometry(0.2, 0.2, 0.2, 14),
      new T.MeshLambertMaterial({ color: COLORS.be, emissive: COLORS.be, emissiveIntensity: 0.2 })
    );
    rtrLed.position.set(-0.72, 4.24, 0);
    grp.add(rtrLed);

    // RX Ingress Portal + LLR Discard Window Shield (UE 1.1 §5.2.9)
    const rxPortal = new T.Mesh(
      new T.TorusGeometry(1.08, 0.11, 12, 28),
      new T.MeshLambertMaterial({ color: COLORS.good, emissive: COLORS.good, emissiveIntensity: 0.25 })
    );
    rxPortal.rotation.y = Math.PI / 2;
    rxPortal.position.set(-2.25, 0.45, RAIL_Z);
    grp.add(rxPortal);

    const rxDiscardShield = new T.Mesh(
      new T.CircleGeometry(1.0, 24),
      new T.MeshBasicMaterial({ color: COLORS.nack, transparent: true, opacity: 0, side: T.DoubleSide, depthWrite: false })
    );
    rxDiscardShield.rotation.y = Math.PI / 2;
    rxDiscardShield.position.set(-2.25, 0.45, RAIL_Z);
    grp.add(rxDiscardShield);

    // Receiver Input Buffer Cell Grid (4×2 = 8 sculpted cell blocks, §5.2.10.1)
    const bufFrame = addBox(grp, 3.0, 2.2, 2.1, mix(theme.box, COLORS.good, 0.12).getHex(), { opacity: 0.18, edgeColor: COLORS.portB, edgeOpacity: 0.65 });
    bufFrame.position.set(0.15, 0.95, RAIL_Z);
    const cells = [];
    for (let i = 0; i < 8; i++) {
      const col = i % 4;
      const row = Math.floor(i / 4);
      const cell = addBox(grp, 0.56, 0.56, 1.35, theme.box, { opacity: 0.16, edgeOpacity: 0.5 });
      const baseY = 0.45 + row * 0.78;
      cell.position.set(-0.85 + col * 0.66, baseY, RAIL_Z);
      cells.push({ mesh: cell, baseY });
    }

    // Egress Buffer Drain Riser (cells draining out to upper switch/fabric increment R_VC_CF!)
    const drainRiser = new T.Mesh(
      new T.CylinderGeometry(0.16, 0.16, 2.2, 10),
      new T.MeshLambertMaterial({ color: COLORS.cf, transparent: true, opacity: 0.26, emissive: COLORS.cf, emissiveIntensity: 0 })
    );
    drainRiser.position.set(0.15, 2.45, RAIL_Z);
    grp.add(drainRiser);

    // CF_Update CtlOS Generator Engine + CF_min / CF_max timer indicators (-Z side)
    const cfGenBox = addBox(grp, 2.8, 1.35, 2.1, mix(theme.box, COLORS.cf, 0.24).getHex(), { tintWithBox: COLORS.cf, tintAmount: 0.24 });
    cfGenBox.position.set(-0.2, -0.55, FB_Z);

    const fbBus = new T.Mesh(
      new T.BoxGeometry(0.24, 0.24, 4.6),
      new T.MeshLambertMaterial({ color: COLORS.cf, transparent: true, opacity: 0.25, emissive: COLORS.cf, emissiveIntensity: 0 })
    );
    fbBus.position.set(1.25, -0.55, 0);
    grp.add(fbBus);

    // Timer indicator bars (CF_min_timer & CF_max_timer)
    const cfMinBar = new T.Mesh(
      new T.BoxGeometry(0.24, 1.6, 0.24),
      new T.MeshLambertMaterial({ color: COLORS.warn, emissive: COLORS.warn, emissiveIntensity: 0.35 })
    );
    cfMinBar.position.set(-1.75, 0.3, FB_Z + 0.45);
    cfMinBar.visible = false;
    grp.add(cfMinBar);

    const cfMaxBar = new T.Mesh(
      new T.BoxGeometry(0.24, 1.6, 0.24),
      new T.MeshLambertMaterial({ color: COLORS.bad, emissive: COLORS.bad, emissiveIntensity: 0.45 })
    );
    cfMaxBar.position.set(-1.75, 0.3, FB_Z - 0.45);
    cfMaxBar.visible = false;
    grp.add(cfMaxBar);

    return {
      group: grp, chassis, backplate, deck, lldpPod, lldpRing, wantLed, rtrLed,
      rxPortal, rxDiscardShield, cells, drainRiser, cfGenBox, fbBus, cfMinBar, cfMaxBar
    };
  }

  // ===========================================================================
  // 2. BIDIRECTIONAL WAVEGUIDES (Blue A→B Data/CC, Green B→A CF_Update)
  // ===========================================================================
  function buildChannel(z, color, dir) {
    const grp = new T.Group();
    grp.position.set(0, 0, z);
    scene.add(grp);

    const span = (BX - AX) - 5.1;
    const railGeo = new T.BoxGeometry(span, 0.1, 0.14);
    const railMat = new T.MeshLambertMaterial({ color, transparent: true, opacity: 0.52, emissive: color, emissiveIntensity: 0.12 });
    const railF = new T.Mesh(railGeo, railMat);
    const railB = new T.Mesh(railGeo, railMat);
    railF.position.set(0, -0.18, 0.4);
    railB.position.set(0, -0.18, -0.4);
    grp.add(railF, railB);

    const bedMat = new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.08, side: T.DoubleSide, depthWrite: false });
    const bed = new T.Mesh(new T.PlaneGeometry(span, 1.25), bedMat);
    bed.rotation.x = -Math.PI / 2;
    bed.position.set(0, -0.24, 0);
    grp.add(bed);

    const chevrons = [];
    for (let i = 0; i < 6; i++) {
      const cone = new T.Mesh(
        new T.ConeGeometry(0.2, 0.56, 6),
        new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.5 })
      );
      cone.rotation.z = dir > 0 ? -Math.PI / 2 : Math.PI / 2;
      cone.position.set(0, -0.18, 0);
      grp.add(cone);
      chevrons.push(cone);
    }

    const midRing = new T.Mesh(
      new T.TorusGeometry(1.12, 0.075, 10, 26),
      new T.MeshLambertMaterial({ color: COLORS.link, transparent: true, opacity: 0.26, emissive: 0x000000 })
    );
    midRing.rotation.y = Math.PI / 2;
    midRing.position.set(0, 0.35, 0);
    grp.add(midRing);

    return { group: grp, span, dir, color, railMat, bedMat, chevrons, midRing };
  }

  // ===========================================================================
  // 3. DISTINCT 3D WIRE FORMAT MESHES (Data / CC_Update 64B / CF_Update 8B / LLDP)
  // ===========================================================================
  function buildDataOrCCPacket() {
    const grp = new T.Group();
    const bodyGeo = new T.BoxGeometry(2.05, 0.68, 0.98);
    const bodyMat = new T.MeshLambertMaterial({ color: COLORS.data, emissive: COLORS.data, emissiveIntensity: 0.22 });
    const body = new T.Mesh(bodyGeo, bodyMat);
    body.add(new T.LineSegments(new T.EdgesGeometry(bodyGeo), new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45 })));
    grp.add(body);

    const headMat = new T.MeshLambertMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 0.3 });
    const head = new T.Mesh(new T.BoxGeometry(0.55, 0.7, 1.0), headMat);
    head.position.x = 1.28;
    grp.add(head);

    const tailMat = new T.MeshLambertMaterial({ color: COLORS.cf, emissive: COLORS.cf, emissiveIntensity: 0.28 });
    const tail = new T.Mesh(new T.BoxGeometry(0.42, 0.7, 1.0), tailMat);
    tail.position.x = -1.22;
    grp.add(tail);

    // Optional gold control stripe for 64B CC_Update MAC Control frame (0x8808/0xFFFE)
    const ccStripe = new T.Mesh(
      new T.BoxGeometry(0.42, 0.74, 1.04),
      new T.MeshLambertMaterial({ color: COLORS.tlv, emissive: COLORS.tlv, emissiveIntensity: 0.4 })
    );
    ccStripe.position.x = 0.75;
    ccStripe.visible = false;
    grp.add(ccStripe);

    const topMat = new T.MeshBasicMaterial({ transparent: true });
    const topPlate = new T.Mesh(new T.PlaneGeometry(1.85, 0.72), topMat);
    topPlate.rotation.x = -Math.PI / 2;
    topPlate.position.y = 0.36;
    grp.add(topPlate);

    const auraMat = new T.MeshBasicMaterial({ color: COLORS.cc, wireframe: true, transparent: true, opacity: 0 });
    const aura = new T.Mesh(new T.BoxGeometry(3.2, 0.98, 1.32), auraMat);
    grp.add(aura);

    grp.visible = false;
    scene.add(grp);
    return { group: grp, bodyMat, headMat, tailMat, ccStripe, topMat, auraMat };
  }

  function buildCFUpdateCapsule() {
    // Compact 8-Byte CF_Update CtlOS (0x5C / Type 0x10 / O-code 0x6)
    const grp = new T.Group();
    const coreGeo = new T.CylinderGeometry(0.44, 0.44, 1.48, 6);
    coreGeo.rotateZ(Math.PI / 2);
    const coreMat = new T.MeshLambertMaterial({ color: COLORS.cf, emissive: COLORS.cf, emissiveIntensity: 0.35 });
    const core = new T.Mesh(coreGeo, coreMat);
    core.add(new T.LineSegments(new T.EdgesGeometry(coreGeo), new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55 })));
    grp.add(core);

    const collar = new T.Mesh(
      new T.TorusGeometry(0.54, 0.08, 10, 20),
      new T.MeshLambertMaterial({ color: 0xffffff, emissive: COLORS.cf, emissiveIntensity: 0.4 })
    );
    collar.rotation.y = Math.PI / 2;
    grp.add(collar);

    const pulseRing = new T.Mesh(
      new T.TorusGeometry(0.74, 0.05, 8, 24),
      new T.MeshBasicMaterial({ color: COLORS.cf, transparent: true, opacity: 0.55 })
    );
    pulseRing.rotation.y = Math.PI / 2;
    grp.add(pulseRing);

    const nose = new T.Mesh(
      new T.ConeGeometry(0.32, 0.48, 6),
      new T.MeshLambertMaterial({ color: 0xffffff, emissive: COLORS.cf, emissiveIntensity: 0.45 })
    );
    nose.rotation.z = -Math.PI / 2;
    nose.position.x = 0.94;
    grp.add(nose);

    const topMat = new T.MeshBasicMaterial({ transparent: true });
    const topPlate = new T.Mesh(new T.PlaneGeometry(1.3, 0.48), topMat);
    topPlate.rotation.x = -Math.PI / 2;
    topPlate.position.y = 0.52;
    grp.add(topPlate);

    grp.visible = false;
    scene.add(grp);
    return { group: grp, coreMat, collar, pulseRing, nose, topMat };
  }

  function buildLldpPacket() {
    const grp = new T.Group();
    const bodyGeo = new T.BoxGeometry(1.85, 0.54, 0.88);
    const bodyMat = new T.MeshLambertMaterial({ color: COLORS.lldp, emissive: COLORS.lldp, emissiveIntensity: 0.3 });
    const body = new T.Mesh(bodyGeo, bodyMat);
    body.add(new T.LineSegments(new T.EdgesGeometry(bodyGeo), new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45 })));
    grp.add(body);

    // Gold UE CBFC TLV crest (CID FA-7A-CB)
    const crest = new T.Mesh(
      new T.BoxGeometry(1.05, 0.25, 0.58),
      new T.MeshLambertMaterial({ color: COLORS.tlv, emissive: COLORS.tlv, emissiveIntensity: 0.4 })
    );
    crest.position.y = 0.4;
    grp.add(crest);

    const topMat = new T.MeshBasicMaterial({ transparent: true });
    const topPlate = new T.Mesh(new T.PlaneGeometry(1.65, 0.62), topMat);
    topPlate.rotation.x = -Math.PI / 2;
    topPlate.position.y = 0.54;
    grp.add(topPlate);

    grp.visible = false;
    scene.add(grp);
    return { group: grp, bodyMat, topMat };
  }

  // ===========================================================================
  // 4. CAMERA PRESETS & ASPECT-AWARE AUTO-FRAMING
  // ===========================================================================
  function getCameraPreset(preset) {
    const aspect = Math.max(0.85, (host.clientWidth || 720) / Math.max(1, host.clientHeight || 400));
    const tanHalfV = Math.tan((camera.fov * Math.PI) / 360);
    const tanHalfH = tanHalfV * aspect;
    const halfW = Math.abs(AX) + 4.2;
    const fitDist = Math.max(25.5, (halfW / tanHalfH) * 1.07);

    if (preset === 'top') {
      return { pos: new T.Vector3(0, fitDist * 0.92, fitDist * 0.36), target: new T.Vector3(0, 0.2, 0) };
    }
    if (preset === 'portA') {
      return { pos: new T.Vector3(AX + 3.0, 7.8, 13.8), target: new T.Vector3(AX + 0.3, 0.8, 0) };
    }
    if (preset === 'portB') {
      return { pos: new T.Vector3(BX - 3.0, 7.8, 13.8), target: new T.Vector3(BX - 0.3, 0.8, 0) };
    }
    return { pos: new T.Vector3(0, fitDist * 0.46 + 0.5, fitDist * 0.89), target: new T.Vector3(0, 0.45, 0) };
  }

  function setCameraPreset(preset, instant = false) {
    if (!camera || !controls) return;
    const dest = getCameraPreset(preset);
    baseDistance = dest.pos.distanceTo(dest.target);
    if (instant) {
      camera.position.copy(dest.pos);
      updatingControls = true;
      controls.target.copy(dest.target);
      controls.update();
      updatingControls = false;
      camAnim = null;
      paint();
      return;
    }
    camAnim = {
      start: performance.now(),
      duration: 400,
      fromPos: camera.position.clone(),
      toPos: dest.pos,
      fromTarget: controls.target.clone(),
      toTarget: dest.target
    };
    ensureLoop();
  }

  function wheelZoom(event) {
    if (!ready) return;
    event.preventDefault();
    if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    else event.stopPropagation();
    const rect = host.getBoundingClientRect();
    const pointer = new T.Vector2(
      (event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2
    );
    const scale = event.deltaY < 0 ? 0.88 : 1 / 0.88;
    const ray = new T.Raycaster();
    ray.setFromCamera(pointer, camera);
    const plane = new T.Plane(new T.Vector3(0, 1, 0), 0);
    const hit = new T.Vector3();
    if (ray.ray.intersectPlane(plane, hit)) controls.target.lerp(hit, 1 - scale);
    const offset = camera.position.clone().sub(controls.target);
    offset.setLength(Math.min(56, Math.max(7, offset.length() * scale)));
    camera.position.copy(controls.target).add(offset);
    updatingControls = true;
    controls.update();
    updatingControls = false;
    ensureLoop();
  }

  // ===========================================================================
  // 5. SCENE INITIALIZATION
  // ===========================================================================
  function makeTag(cls) {
    const node = document.createElement('div');
    node.className = 'cb3d-lbl ' + cls;
    node.hidden = true;
    labelHost.appendChild(node);
    return node;
  }

  function build() {
    readTheme();
    try {
      renderer = new T.WebGLRenderer({ antialias: true, alpha: false });
    } catch {
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(new T.Color(theme.bg), 1);
    renderer.domElement.setAttribute('aria-hidden', 'true');
    host.appendChild(renderer.domElement);

    scene = new T.Scene();
    scene.background = new T.Color(theme.bg);
    scene.add(new T.HemisphereLight(0xffffff, 0x7b8ba3, 1.12));
    const key = new T.DirectionalLight(0xffffff, 0.78);
    key.position.set(-14, 26, 22);
    scene.add(key);
    const rim = new T.DirectionalLight(0xb8d4ff, 0.35);
    rim.position.set(16, 15, -20);
    scene.add(rim);

    gridHelper = new T.GridHelper(64, 32, theme.rule, theme.rule);
    gridHelper.position.set(0, -2.35, 0);
    gridHelper.scale.z = 0.3;
    gridHelper.material.transparent = true;
    gridHelper.material.opacity = 0.28;
    scene.add(gridHelper);

    senderPort = buildSenderPort();
    receiverPort = buildReceiverPort();
    fwdChannel = buildChannel(RAIL_Z, COLORS.data, 1);
    revChannel = buildChannel(FB_Z, COLORS.cf, -1);

    dataPacket = buildDataOrCCPacket();
    ctlosPacket = buildCFUpdateCapsule();
    lldpPacket = buildLldpPacket();

    // Reusable 3D FX Pool (zero GC)
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const e = ((i % 3) - 1) * 0.6;
      const m = new T.Mesh(
        new T.OctahedronGeometry(0.2, 0),
        new T.MeshBasicMaterial({ color: COLORS.bad, transparent: true, opacity: 0 })
      );
      m.userData = { vx: Math.cos(a) * 2.2, vy: 0.9 + e * 1.6, vz: Math.sin(a) * 1.8 };
      m.visible = false;
      scene.add(m);
      shards.push(m);
    }

    shockRing = new T.Mesh(
      new T.TorusGeometry(0.65, 0.08, 10, 28),
      new T.MeshBasicMaterial({ color: COLORS.cf, transparent: true, opacity: 0 })
    );
    shockRing.visible = false;
    scene.add(shockRing);

    drainGhost = new T.Mesh(
      new T.BoxGeometry(0.62, 0.56, 1.15),
      new T.MeshBasicMaterial({ color: COLORS.cf, transparent: true, opacity: 0 })
    );
    drainGhost.visible = false;
    scene.add(drainGhost);

    creditBeamMat = new T.MeshBasicMaterial({ color: COLORS.cf, transparent: true, opacity: 0 });
    creditBeam = new T.Mesh(new T.CylinderGeometry(0.11, 0.11, 1, 8), creditBeamMat);
    creditBeam.visible = false;
    scene.add(creditBeam);

    // Floating projected HUD tags
    labelHost = document.createElement('div');
    labelHost.className = 'cb3d-labels';
    host.appendChild(labelHost);
    tags = {
      creditA: makeTag('is-a'),
      queueA: makeTag('is-a'),
      bufB: makeTag('is-b'),
      handshake: makeTag('is-handshake'),
      alert: makeTag('is-alert'),
      fwdAxis: makeTag('is-axis'),
      revAxis: makeTag('is-axis')
    };
    packetLabel = document.createElement('div');
    packetLabel.className = 'cb3d-lbl is-packet';
    packetLabel.hidden = true;
    labelHost.appendChild(packetLabel);

    camera = new T.PerspectiveCamera(34, 1.6, 0.2, 220);
    controls = new T.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.1;
    controls.screenSpacePanning = true;
    controls.minDistance = 7;
    controls.maxDistance = 56;
    controls.minPolarAngle = 0.18;
    controls.maxPolarAngle = 1.48;
    controls.mouseButtons = { LEFT: T.MOUSE.PAN, MIDDLE: T.MOUSE.DOLLY, RIGHT: T.MOUSE.ROTATE };
    controls.touches = { ONE: T.TOUCH.PAN, TWO: T.TOUCH.DOLLY_ROTATE };
    controls.addEventListener('change', () => {
      if (!updatingControls) ensureLoop();
    });

    renderer.domElement.addEventListener('wheel', wheelZoom, { passive: false, capture: true });
    renderer.domElement.addEventListener('dblclick', event => {
      const rect = renderer.domElement.getBoundingClientRect();
      const ray = new T.Raycaster();
      ray.setFromCamera(new T.Vector2(
        (event.clientX - rect.left) / rect.width * 2 - 1,
        1 - (event.clientY - rect.top) / rect.height * 2), camera);
      const hit = ray.intersectObjects([
        senderPort.chassis, senderPort.backplate, senderPort.deck,
        receiverPort.chassis, receiverPort.backplate, receiverPort.deck
      ], false)[0];
      if (hit && hit.object.userData.focus === 'A') setCameraPreset('portA');
      else if (hit && hit.object.userData.focus === 'B') setCameraPreset('portB');
      else setCameraPreset('iso');
    });

    const wireBtn = (id, preset) => {
      const btn = document.getElementById(id);
      if (btn) btn.onclick = () => setCameraPreset(preset);
    };
    wireBtn('cb-camera', 'iso');
    wireBtn('cb-cam-iso', 'iso');
    wireBtn('cb-cam-top', 'top');
    wireBtn('cb-cam-a', 'portA');
    wireBtn('cb-cam-b', 'portB');

    new ResizeObserver(resize).observe(host);
    window.addEventListener('resize', resize);

    ready = true;
    setCameraPreset('iso', true);
    resize();
    if (pending) apply(pending);
    ensureLoop();
    host.dispatchEvent(new CustomEvent('cb-sync'));
  }

  function resize() {
    if (!ready || panel.hidden) return;
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    if (!hasInitialFrame) {
      hasInitialFrame = true;
      setCameraPreset('iso', true);
    } else {
      paint();
    }
  }

  // ===========================================================================
  // 6. STATE & ANIMATION LOGIC
  // ===========================================================================
  function startFlight(spec) {
    flyState = {
      ...spec,
      start: performance.now(),
      duration: reducedMotion.matches ? 1 : (spec.duration || 1050),
      progress: reducedMotion.matches ? 1 : 0
    };
    ensureLoop();
  }

  function apply(detail) {
    pending = detail;
    if (!ready) return;
    state = detail;

    const op = detail.op;
    const vc = detail.vc;
    const pktC = detail.pktCredits || 1;
    flyState = null;

    switch (op) {
      case 'tx':
      case 'retry':
        if (detail.blocked) {
          startFlight({ kind: 'blocked', dir: 1, text: 'VC ' + vc + ' · 准入阻塞（需 ' + pktC + ' cr）', duration: 600 });
        } else {
          startFlight({ kind: 'data', dir: 1, text: '数据帧 VC ' + vc + ' · −' + pktC + ' cr' });
        }
        break;
      case 'be':
        startFlight({ kind: 'be', dir: 1, bypass: true, text: '尽力而为帧 VC ' + vc + '（免信用旁路）' });
        break;
      case 'loss':
        startFlight({ kind: 'loss', dir: 1, lostAt: 0.5, text: '数据帧丢失 VC ' + vc + ' · 泄漏 ' + pktC + ' cr' });
        break;
      case 'cf':
      case 'cfmax':
        startFlight({
          kind: op === 'cfmax' ? 'cfmax' : 'cf', dir: -1,
          text: (op === 'cfmax' ? 'CF_Update（CF_max 重发）' : 'CF_Update CtlOS') + ' · VC ' + vc + ' CF=' + detail.cfR
        });
        break;
      case 'cflost':
        startFlight({ kind: 'cflost', dir: -1, lostAt: 0.5, text: 'CF_Update CtlOS 在链路丢失' });
        break;
      case 'ccgen':
        startFlight({ kind: 'cc', dir: 1, text: 'CC_Update（64B）· VC ' + (vc < 16 ? '0–15' : '16–31') });
        break;
      case 'ccdrop':
        startFlight({ kind: 'ccdrop', dir: 1, dropAt: 0.85, text: 'CC_Update 在 LLR 丢弃窗被丢弃' });
        break;
      case 'lldp1':
        startFlight({ kind: 'lldp', dir: -1, text: 'LLDP CBFC TLV · Want[' + vc + ']=1' });
        break;
      case 'lldp2':
        startFlight({ kind: 'lldp', dir: 1, text: 'LLDP CBFC TLV · RTS[' + vc + ']=1' });
        break;
      case 'lldp3':
        startFlight({ kind: 'lldp', dir: -1, text: 'LLDP CBFC TLV · RTR[' + vc + ']=1' });
        break;
      case 'rmlldp1':
        startFlight({ kind: 'lldp', dir: -1, text: 'LLDP 移除 · Want[' + vc + ']=0' });
        break;
      case 'rmlldp2':
        startFlight({ kind: 'lldp', dir: 1, text: 'LLDP 移除 · RTS[' + vc + ']=0' });
        break;
      case 'rmlldp3':
        startFlight({ kind: 'lldp', dir: -1, text: 'LLDP 移除 · RTR[' + vc + ']=0' });
        break;
      case 'rmreturn':
        startFlight({ kind: 'cf', dir: -1, text: 'CF_Update · 归还 VC ' + vc + ' 全部信用' });
        break;
      case 'drain':
        startFlight({ kind: 'drain', dir: 0, text: '排空接收缓冲 · R_VC_CF +' + detail.cfR, duration: 900 });
        break;
      case 'rx':
        startFlight({ kind: 'rx', dir: 0, text: '接收缓冲入队', duration: 650 });
        break;
      case 'ccrx':
        startFlight({ kind: 'ccrx', dir: 0, text: detail.token === '严重错误' ? 'LostCredits 越界错误' : 'CC 同步校正', duration: 850 });
        break;
      default:
        break;
    }
    ensureLoop();
  }

  function syncTheme() {
    const bg = css('--scene-bg') || '#eef1f5';
    if (bg.toLowerCase() === (theme.bg || '').toLowerCase()) return;
    readTheme();
    scene.background.set(theme.bg);
    renderer.setClearColor(new T.Color(theme.bg), 1);
    themedEdges.forEach(mat => mat.color.set(theme.edge));
    themedPanels.forEach(item => item.mat.color.copy(mix(theme.box, item.accent, item.amount)));
    if (gridHelper) {
      scene.remove(gridHelper);
      gridHelper.geometry.dispose();
      gridHelper.material.dispose();
      gridHelper = new T.GridHelper(64, 32, theme.rule, theme.rule);
      gridHelper.position.set(0, -2.35, 0);
      gridHelper.scale.z = 0.3;
      gridHelper.material.transparent = true;
      gridHelper.material.opacity = 0.28;
      scene.add(gridHelper);
    }
  }

  function updateVisuals(nowMs) {
    const nowSec = nowMs * 0.001;
    const pulse = 0.5 + 0.5 * Math.sin(nowSec * 5.2);
    const d = state || { vc: 1, used: 0, limit: 4, buf: 0, cc: 0, ccR: 0, cfS: 0, cfR: 0, mode: 'vc', phase: 'reset', op: 'rst' };

    if (flyState) {
      flyState.progress = Math.min(1, (nowMs - flyState.start) / flyState.duration);
    }
    const p = flyState ? flyState.progress : 1;

    // --- 1. Sender Port (A) ---
    const isLldpOp = (d.op || '').includes('lldp') || d.op === 'rxinit' || d.op === 'txinit' || d.op === 'rxready' || d.op === 'rmwant' || d.op === 'rmrts';
    senderPort.lldpRing.material.opacity = isLldpOp ? 0.5 + pulse * 0.45 : (d.lossless ? 0.35 : 0.12);
    senderPort.lldpRing.material.color.setHex(d.lossless ? COLORS.good : (d.phase === 'remove' ? COLORS.warn : COLORS.tlv));
    senderPort.rtsLed.material.color.setHex(d.rts ? COLORS.good : COLORS.be);
    senderPort.rtsLed.material.emissive.setHex(d.rts ? COLORS.good : COLORS.be);
    senderPort.rtsLed.material.emissiveIntensity = d.rts ? 0.6 : 0.15;

    // Sender Queue Slots
    const queued = d.blocked ? 2 : d.inflight ? 1 : 0;
    senderPort.queueSlots.forEach((slot, i) => {
      const on = i < queued;
      const col = d.blocked ? COLORS.warn : COLORS.data;
      slot.mesh.material.color.setHex(on ? col : new T.Color(theme.box).getHex());
      slot.mesh.material.emissive.setHex(on ? col : 0x000000);
      slot.mesh.material.emissiveIntensity = on ? (d.blocked ? 0.4 + pulse * 0.35 : 0.25) : 0;
      slot.mesh.material.opacity = on ? 0.92 : 0.14;
      if (on) {
        slot.decalMat.map = makeBadgeTexture(d.blocked ? 'WAIT VC' + d.vc : 'VC ' + d.vc, d.blocked ? '#92400e' : '#155e75', '#ffffff', null);
        slot.decalMat.opacity = 0.95;
        slot.decalMat.needsUpdate = true;
      } else {
        slot.decalMat.opacity = 0;
      }
    });

    // Credit Admission Gate & Backpressure Shield
    const admCol = d.blocked ? COLORS.warn : d.lossless ? COLORS.good : COLORS.be;
    senderPort.admPortal.material.color.setHex(admCol);
    senderPort.admPortal.material.emissive.setHex(admCol);
    senderPort.admPortal.material.emissiveIntensity = d.blocked ? 0.5 + pulse * 0.45 : 0.28;
    senderPort.blockShield.material.opacity = d.blocked ? (0.32 + pulse * 0.22) : 0;
    senderPort.bypassTube.material.opacity = d.op === 'be' ? 0.92 : 0.22;
    senderPort.bypassTube.material.emissiveIntensity = d.op === 'be' ? 0.5 + pulse * 0.3 : 0;

    // Per-VC Credit Accounting Bank
    const vcLim = Math.max(1, Math.min(8, d.limit || 4));
    const vcUsed = Math.max(0, Math.min(vcLim, d.used || 0));
    const cfArriving = (d.op === 'cf' || d.op === 'cfmax') && p > 0.78;
    senderPort.creditSegs.forEach((seg, i) => {
      const show = i < vcLim;
      seg.mesh.visible = show;
      if (!show) return;
      const isUsed = i < vcUsed;
      const col = isUsed ? (vcUsed >= vcLim ? COLORS.bad : COLORS.warn) : COLORS.good;
      seg.mesh.material.color.setHex(col);
      seg.mesh.material.emissive.setHex(cfArriving && !isUsed ? COLORS.cf : col);
      seg.mesh.material.emissiveIntensity = cfArriving && !isUsed ? 0.65 : (isUsed ? 0.28 : 0.16);
      seg.mesh.scale.setScalar(cfArriving && !isUsed ? 1 + pulse * 0.1 : 1);
    });

    // Shared Port Credit Pool Tower (visible in `port` mode)
    const isPortMode = d.mode === 'port' && d.portLimit != null;
    senderPort.portCreditGroup.visible = isPortMode;
    if (isPortMode) {
      const pLim = Math.max(1, Math.min(8, d.portLimit || 4));
      const pUsed = Math.max(0, Math.min(pLim, d.portUsed || 0));
      senderPort.portSegs.forEach((seg, i) => {
        seg.mesh.visible = i < pLim;
        if (i >= pLim) return;
        const isUsed = i < pUsed;
        const col = isUsed ? (pUsed >= pLim ? COLORS.bad : COLORS.nack) : COLORS.good;
        seg.mesh.material.color.setHex(col);
        seg.mesh.material.emissive.setHex(col);
        seg.mesh.material.emissiveIntensity = isUsed ? 0.35 : 0.15;
      });
    }

    senderPort.fbBus.material.opacity = cfArriving ? 0.9 : 0.2;
    senderPort.fbBus.material.emissiveIntensity = cfArriving ? 0.65 : 0;
    senderPort.ccTimerFill.visible = d.op === 'ccgen' || Boolean(d.ccDue);

    // --- 2. Receiver Port (B) ---
    receiverPort.lldpRing.material.opacity = isLldpOp ? 0.5 + pulse * 0.45 : (d.lossless ? 0.35 : 0.12);
    receiverPort.lldpRing.material.color.setHex(d.lossless ? COLORS.good : (d.phase === 'remove' ? COLORS.warn : COLORS.tlv));
    receiverPort.wantLed.material.color.setHex(d.want ? COLORS.warn : COLORS.be);
    receiverPort.wantLed.material.emissive.setHex(d.want ? COLORS.warn : COLORS.be);
    receiverPort.wantLed.material.emissiveIntensity = d.want ? 0.65 : 0.15;
    receiverPort.rtrLed.material.color.setHex(d.rtr ? COLORS.good : COLORS.be);
    receiverPort.rtrLed.material.emissive.setHex(d.rtr ? COLORS.good : COLORS.be);
    receiverPort.rtrLed.material.emissiveIntensity = d.rtr ? 0.65 : 0.15;

    // RX Ingress Portal & LLR Discard Window Shield
    const isDiscardWin = d.op === 'ccdrop';
    const isError = d.op === 'ccbad' || (d.op === 'ccrx' && d.token === '严重错误');
    const rxCol = isError ? COLORS.bad : isDiscardWin ? COLORS.nack : d.op === 'ccrx' ? COLORS.cc : COLORS.good;
    receiverPort.rxPortal.material.color.setHex(rxCol);
    receiverPort.rxPortal.material.emissive.setHex(rxCol);
    receiverPort.rxPortal.material.emissiveIntensity = (isDiscardWin || isError) ? 0.55 + pulse * 0.4 : 0.26;
    receiverPort.rxDiscardShield.material.opacity = isDiscardWin ? (0.35 + pulse * 0.2) : 0;

    // Receiver Input Buffer Cell Grid
    const bufCount = Math.max(0, Math.min(8, d.buf || 0));
    receiverPort.cells.forEach((cell, i) => {
      const filled = i < bufCount;
      cell.mesh.material.color.setHex(filled ? COLORS.portB : new T.Color(theme.box).getHex());
      cell.mesh.material.emissive.setHex(filled ? COLORS.cf : 0x000000);
      cell.mesh.material.emissiveIntensity = filled ? (d.op === 'rx' ? 0.45 + pulse * 0.35 : 0.25) : 0;
      cell.mesh.material.opacity = filled ? 0.94 : 0.15;
      cell.mesh.scale.setScalar(filled && d.op === 'rx' && p < 0.9 ? 1 + Math.sin(p * Math.PI) * 0.18 : 1);
    });

    const draining = d.op === 'drain' || d.op === 'rmreturn';
    receiverPort.drainRiser.material.opacity = draining ? 0.9 : 0.22;
    receiverPort.drainRiser.material.emissiveIntensity = draining ? 0.65 : 0;
    const sendingCf = d.op === 'cf' || d.op === 'cfmax' || d.op === 'cflost' || d.op === 'rmreturn';
    receiverPort.fbBus.material.opacity = (draining || sendingCf) ? 0.88 : 0.2;
    receiverPort.fbBus.material.emissiveIntensity = (draining || sendingCf) ? 0.55 : 0;
    receiverPort.cfMinBar.visible = Boolean(d.cfWait) || d.op === 'cfwait';
    receiverPort.cfMaxBar.visible = Boolean(d.cfMaxDue) || d.op === 'cflost' || d.op === 'cfmax';

    // --- 3. Waveguide Chevrons & Mid-Link Ring ---
    const fwdActive = Boolean(flyState && flyState.dir > 0);
    const revActive = Boolean(flyState && flyState.dir < 0);
    [
      { ch: fwdChannel, active: fwdActive, lost: d.op === 'loss' },
      { ch: revChannel, active: revActive, lost: d.op === 'cflost' }
    ].forEach(({ ch, active, lost }) => {
      ch.railMat.opacity = active ? 0.85 : 0.38;
      ch.railMat.emissiveIntensity = active ? 0.3 : 0.08;
      ch.bedMat.opacity = active ? 0.14 : 0.05;
      const spd = reducedMotion.matches ? 0 : (active ? 0.44 : 0.15);
      ch.chevrons.forEach((cone, idx) => {
        const frac = ((idx / ch.chevrons.length) + nowSec * spd) % 1;
        cone.position.x = ch.dir * (-ch.span / 2 + 0.8 + frac * (ch.span - 1.6));
        cone.material.opacity = active ? 0.78 : 0.25;
      });
      ch.midRing.material.color.setHex(lost ? COLORS.bad : COLORS.link);
      ch.midRing.material.emissive.setHex(lost ? COLORS.bad : 0x000000);
      ch.midRing.material.emissiveIntensity = lost ? 0.65 : 0;
      ch.midRing.material.opacity = lost ? 0.92 : 0.26;
      ch.midRing.rotation.x = lost ? nowSec * 1.8 : 0;
    });

    // --- 4. Active Packet / CtlOS / LLDP / FX Choreography ---
    dataPacket.group.visible = false;
    ctlosPacket.group.visible = false;
    lldpPacket.group.visible = false;
    shards.forEach(s => { s.visible = false; });
    shockRing.visible = false;
    drainGhost.visible = false;
    creditBeam.visible = false;

    let activePos = null;
    let activeKind = '';

    if (flyState) {
      const k = flyState.kind;
      const dir = flyState.dir;
      const startX = dir > 0 ? AX + 2.3 : BX - 2.3;
      const endX = dir > 0 ? BX - 2.3 : AX + 2.3;

      if (k === 'blocked') {
        // Stalled frame pulsing right against A's Credit Admission Gate!
        dataPacket.group.visible = true;
        const bx = AX + 1.15 + Math.sin(nowSec * 7) * 0.12;
        dataPacket.group.position.set(bx, 0.55, RAIL_Z);
        dataPacket.group.rotation.set(0, 0, 0);
        dataPacket.bodyMat.color.setHex(COLORS.warn);
        dataPacket.bodyMat.emissive.setHex(COLORS.warn);
        dataPacket.headMat.color.setHex(COLORS.warn);
        dataPacket.tailMat.color.setHex(COLORS.bad);
        dataPacket.ccStripe.visible = false;
        dataPacket.auraMat.color.setHex(COLORS.warn);
        dataPacket.auraMat.opacity = 0.45 + pulse * 0.35;
        dataPacket.topMat.map = makeBadgeTexture('BLOCKED', '#92400e', '#ffffff', '#fbbf24');
        dataPacket.topMat.needsUpdate = true;
        activePos = dataPacket.group.position.clone();
        activeKind = 'blocked';
      } else if (k === 'drain') {
        const dp = p >= 0.99 ? ((nowSec * 1.1) % 1) : p;
        drainGhost.visible = true;
        drainGhost.position.set(BX + 0.15, 0.9 + dp * 2.1, RAIL_Z);
        drainGhost.material.opacity = Math.max(0.15, 0.85 * (1 - dp * 0.85));
        shockRing.visible = true;
        shockRing.position.set(BX - 0.2, -0.55, FB_Z);
        shockRing.rotation.set(Math.PI / 2, 0, 0);
        shockRing.scale.setScalar(0.8 + dp * 1.6);
        shockRing.material.color.setHex(COLORS.cf);
        shockRing.material.opacity = 0.85 * (1 - dp);
      } else if (k === 'rx' || k === 'ccrx') {
        const rp = p >= 0.99 ? ((nowSec * 1.1) % 1) : p;
        shockRing.visible = true;
        shockRing.position.set(BX + 0.15, 0.9, RAIL_Z);
        shockRing.rotation.set(Math.PI / 2, 0, 0);
        shockRing.scale.setScalar(0.9 + rp * 1.8);
        const col = isError ? COLORS.bad : k === 'ccrx' ? COLORS.cc : COLORS.good;
        shockRing.material.color.setHex(col);
        shockRing.material.opacity = 0.85 * (1 - rp);
      } else if (k === 'lldp') {
        const effP = Math.min(p, 0.9);
        const x = startX + (endX - startX) * effP;
        const y = 4.0 + Math.sin((effP / 0.9) * Math.PI) * 1.15;
        lldpPacket.group.visible = true;
        lldpPacket.group.position.set(x, y, dir > 0 ? 0.65 : -0.65);
        lldpPacket.group.rotation.set(0, dir > 0 ? 0 : Math.PI, 0);
        const isRemove = d.phase === 'remove';
        lldpPacket.bodyMat.color.setHex(isRemove ? COLORS.warn : COLORS.lldp);
        lldpPacket.bodyMat.emissive.setHex(isRemove ? COLORS.warn : COLORS.lldp);
        lldpPacket.topMat.map = makeBadgeTexture(isRemove ? 'LLDP RM' : 'CBFC TLV', isRemove ? '#92400e' : '#312e81', '#ffffff', '#eab308');
        lldpPacket.topMat.needsUpdate = true;
        activePos = lldpPacket.group.position.clone();
        activeKind = 'lldp';
      } else if (k === 'cf' || k === 'cfmax' || k === 'cflost') {
        const lostAt = flyState.lostAt || 0;
        const effP = lostAt ? Math.min(p, lostAt) : Math.min(p, 0.92);
        const x = startX + (endX - startX) * effP;
        const y = 0.55 + Math.sin((effP / 0.92) * Math.PI) * 0.26;
        let rotZ = 0;

        if (lostAt && p >= lostAt) {
          const lp = p >= 0.99 ? ((nowSec * 1.15) % 1) : (p - lostAt) / (1 - lostAt);
          shards.forEach(s => {
            s.visible = true;
            s.material.color.setHex(COLORS.bad);
            s.material.opacity = Math.max(0, 0.95 * (1 - lp));
            s.position.set(x + s.userData.vx * lp * 1.3, y + s.userData.vy * lp * 1.1, FB_Z + s.userData.vz * lp * 1.3);
          });
          shockRing.visible = true;
          shockRing.position.set(x, y, FB_Z);
          shockRing.rotation.set(0, Math.PI / 2, 0);
          shockRing.scale.setScalar(0.8 + lp * 2.3);
          shockRing.material.color.setHex(COLORS.bad);
          shockRing.material.opacity = 0.92 * (1 - lp);
          rotZ = 0.25 * Math.sin(nowSec * 8);
        } else if (!lostAt && p > 0.78) {
          const ap = p >= 0.99 ? ((nowSec * 1.15) % 1) : (p - 0.78) / 0.22;
          shockRing.visible = true;
          shockRing.position.set(AX + 0.15, 0.45, FB_Z);
          shockRing.rotation.set(Math.PI / 2, 0, 0);
          shockRing.scale.setScalar(0.8 + ap * 1.5);
          shockRing.material.color.setHex(COLORS.cf);
          shockRing.material.opacity = 0.88 * (1 - ap);
        }

        const cCol = (lostAt && p >= lostAt) ? COLORS.bad : k === 'cfmax' ? COLORS.cfMax : COLORS.cf;
        ctlosPacket.group.visible = true;
        ctlosPacket.coreMat.color.setHex(cCol);
        ctlosPacket.coreMat.emissive.setHex(cCol);
        ctlosPacket.collar.material.emissive.setHex(cCol);
        ctlosPacket.nose.material.emissive.setHex(cCol);
        ctlosPacket.pulseRing.material.color.setHex(cCol);
        ctlosPacket.pulseRing.scale.setScalar(1 + 0.18 * Math.sin(nowSec * 9));
        ctlosPacket.topMat.map = makeBadgeTexture(lostAt && p >= lostAt ? 'CF LOST' : 'CF VC' + d.vc, lostAt && p >= lostAt ? '#991b1b' : k === 'cfmax' ? '#854d0e' : '#15803d', '#ffffff', null);
        ctlosPacket.topMat.needsUpdate = true;
        ctlosPacket.group.position.set(x, y, FB_Z);
        ctlosPacket.group.rotation.set(0, Math.PI, rotZ);
        activePos = ctlosPacket.group.position.clone();
        activeKind = lostAt ? 'loss' : 'cf';
      } else {
        // Data / Best-Effort / Loss / CC_Update / CC_Drop on Forward Rail
        const lostAt = flyState.lostAt || 0;
        const dropAt = flyState.dropAt || 0;
        const effP = lostAt ? Math.min(p, lostAt) : Math.min(p, 0.92);
        const x = startX + (endX - startX) * effP;
        let y = 0.55 + Math.sin((effP / 0.92) * Math.PI) * 0.26;
        let zPos = RAIL_Z;
        let rotZ = 0;

        if (flyState.bypass && p < 0.2) {
          const bp = p / 0.2;
          zPos = RAIL_Z + Math.sin(bp * Math.PI) * 1.15;
          y += Math.sin(bp * Math.PI) * 0.95;
        }
        if (lostAt && p >= lostAt) {
          const lp = p >= 0.99 ? ((nowSec * 1.15) % 1) : (p - lostAt) / (1 - lostAt);
          shards.forEach(s => {
            s.visible = true;
            s.material.color.setHex(COLORS.bad);
            s.material.opacity = Math.max(0, 0.95 * (1 - lp));
            s.position.set(x + s.userData.vx * lp * 1.35, y + s.userData.vy * lp * 1.15, RAIL_Z + s.userData.vz * lp * 1.35);
          });
          shockRing.visible = true;
          shockRing.position.set(x, y, RAIL_Z);
          shockRing.rotation.set(0, Math.PI / 2, 0);
          shockRing.scale.setScalar(0.8 + lp * 2.4);
          shockRing.material.color.setHex(COLORS.bad);
          shockRing.material.opacity = 0.92 * (1 - lp);
          rotZ = -0.25 * Math.sin(nowSec * 8);
        } else if (dropAt && p >= dropAt) {
          const ap = Math.min(1, (p - dropAt) / (1 - dropAt));
          const sp = p >= 0.99 ? ((nowSec * 1.2) % 1) : ap;
          y = 0.55 - ap * 1.45;
          rotZ = -ap * 0.65;
          shards.forEach(s => {
            s.visible = true;
            s.material.color.setHex(COLORS.nack);
            s.material.opacity = Math.max(0, 0.9 * (1 - sp));
            s.position.set(x + s.userData.vx * sp * 0.85, 0.3 + s.userData.vy * sp * 0.7, RAIL_Z + s.userData.vz * sp * 0.85);
          });
        }

        const isCC = k === 'cc' || k === 'ccdrop';
        const isBE = k === 'be';
        const isBad = (lostAt && p >= lostAt) || (dropAt && p >= dropAt);
        const bCol = isBad ? COLORS.bad : isCC ? COLORS.cc : isBE ? COLORS.be : COLORS.data;
        dataPacket.group.visible = true;
        dataPacket.bodyMat.color.setHex(bCol);
        dataPacket.bodyMat.emissive.setHex(bCol);
        dataPacket.headMat.color.setHex(isBE ? 0x94a3b8 : isCC ? COLORS.tlv : 0x38bdf8);
        dataPacket.tailMat.color.setHex(isBad ? COLORS.bad : COLORS.cf);
        dataPacket.ccStripe.visible = isCC;
        dataPacket.auraMat.color.setHex(isBad ? COLORS.bad : COLORS.cc);
        dataPacket.auraMat.opacity = (isCC || isBad) ? 0.52 : 0;
        const badge = isBad ? (dropAt ? 'DROPPED' : 'LOST') : isCC ? 'CC 64B' : isBE ? 'BE VC' + d.vc : 'DATA VC' + d.vc;
        const bg = isBad ? '#991b1b' : isCC ? '#5b21b6' : isBE ? '#334155' : '#0369a1';
        dataPacket.topMat.map = makeBadgeTexture(badge, bg, '#ffffff', isBE ? null : '#38bdf8');
        dataPacket.topMat.needsUpdate = true;
        dataPacket.group.position.set(x, y, zPos);
        dataPacket.group.rotation.set(0, 0, rotZ);
        activePos = dataPacket.group.position.clone();
        activeKind = isBad ? 'loss' : isCC ? 'cc' : isBE ? 'be' : 'data';
      }
    }

    return { activePos, activeKind };
  }

  function projectToHost(worldPos) {
    const v = worldPos.clone().project(camera);
    const visible = v.z >= -1 && v.z <= 1 && Math.abs(v.x) <= 1.06 && Math.abs(v.y) <= 1.06;
    return { x: (v.x * 0.5 + 0.5) * 100, y: (0.5 - v.y * 0.5) * 100, ndcY: v.y, visible };
  }

  function placeTag(node, show, worldPos, text, alertCls) {
    if (!node) return;
    if (!show) { node.hidden = true; return; }
    const pt = projectToHost(worldPos);
    node.hidden = !pt.visible;
    if (!pt.visible) return;
    if (node.textContent !== text) node.textContent = text;
    node.classList.toggle('is-warn', Boolean(alertCls));
    node.style.setProperty('--cb-x', pt.x.toFixed(2) + '%');
    node.style.top = pt.y.toFixed(2) + '%';
  }

  function updateHUD(activePos, activeKind) {
    if (!labelHost) return;
    const d = state || { vc: 1, used: 0, limit: 4, buf: 0, cc: 0, ccR: 0, cfR: 0, mode: 'vc', phase: 'reset', op: 'rst' };

    const creditText = d.mode === 'port' && d.portLimit != null
      ? '端口共享 S_P_CU ' + d.portUsed + '/' + d.portLimit + ' · VC ' + d.vc + ' CU=' + d.used
      : '信用 S_VC_CU ' + d.used + ' / ' + (d.limit || 0) + ' · CC=' + d.cc;
    placeTag(tags.creditA, true, new T.Vector3(AX + 0.6, 6.25, FB_Z), creditText, d.blocked || (d.limit > 0 && d.used >= d.limit));

    const qText = 'VC ' + d.vc + ' · ' + (d.blocked ? '背压阻塞' : d.inflight ? '发送在途' : d.lossless ? '无损就绪' : '尽力而为');
    placeTag(tags.queueA, true, new T.Vector3(AX + 0.4, -1.65, RAIL_Z + 1.35), qText, d.blocked);

    const leaked = d.cc != null && d.ccR != null && d.cc > d.ccR && !d.inflight ? (d.cc - d.ccR) : 0;
    const bufText = '接收缓冲 ' + d.buf + ' cr · R_VC_CF=' + d.cfR + (leaked > 0 ? ' · 泄漏 ' + leaked : '');
    placeTag(tags.bufB, true, new T.Vector3(BX - 1.2, 6.25, RAIL_Z), bufText, leaked > 0 || d.op === 'ccdrop');

    // Handshake bit badges during init/remove
    const showHs = d.phase === 'init' || d.phase === 'remove';
    const hsText = 'LLDP 握手 · Want=' + (d.want ? 1 : 0) + '  RTS=' + (d.rts ? 1 : 0) + '  RTR=' + (d.rtr ? 1 : 0);
    placeTag(tags.handshake, showHs, new T.Vector3(0, 6.1, 0), hsText, d.phase === 'remove');

    // Special Alert Banner in upper-center sky
    let alertText = '';
    if (d.op === 'loss') alertText = '✕ 数据帧丢失 · 形成信用泄漏（待 CC_Update 回收）';
    else if (d.op === 'cflost') alertText = '✕ CF_Update 丢失 · 等待 CF_max_timer 周期重发';
    else if (d.op === 'ccdrop') alertText = '⚠ LLR 丢弃窗口 · 过滤 CC_Update 不改 R_VC_CC';
    else if (d.op === 'ccrx' && d.token === '严重错误') alertText = '⚠ LostCredits 超范围 · 上报管理实体';
    else if (d.op === 'cfwait') alertText = '⏳ CF_min_timer 未到期 · 合并信用释放更新';
    else if (d.op === 'wrap') alertText = '↻ 20b CC / 15b CF 回绕边界验证';
    else if (d.blocked) alertText = d.lossless ? '⛔ 信用额度不足 · 发送端背压等待 CF_Update' : '⛔ VC 尚未完成 RTS/RTR 握手 · 禁止消耗信用';
    placeTag(tags.alert, Boolean(alertText) && !showHs, new T.Vector3(0, 6.1, 0), alertText, true);

    placeTag(tags.fwdAxis, true, new T.Vector3(0, -1.3, RAIL_Z + 1.45), 'A → B · 数据帧 / CC_Update (64B)', false);
    placeTag(tags.revAxis, true, new T.Vector3(0, 1.25, FB_Z - 1.45), 'B → A · CF_Update (8B CtlOS)', false);

    // Floating packet callout
    if (activePos && flyState && flyState.text) {
      const pt = projectToHost(activePos);
      packetLabel.hidden = !pt.visible;
      if (pt.visible) {
        if (packetLabel.textContent !== flyState.text) packetLabel.textContent = flyState.text;
        packetLabel.dataset.kind = activeKind || 'data';
        packetLabel.style.setProperty('--cb-x', pt.x.toFixed(2) + '%');
        packetLabel.style.top = pt.y.toFixed(2) + '%';
        packetLabel.classList.toggle('is-below', pt.ndcY > 0.55);
      }
    } else {
      packetLabel.hidden = true;
    }
  }

  function paint(nowMs = performance.now()) {
    if (!ready || !renderer || panel.hidden) return;
    syncTheme();
    if (camAnim && controls) {
      const t = Math.min(1, (nowMs - camAnim.start) / camAnim.duration);
      const ease = t * t * (3 - 2 * t);
      camera.position.lerpVectors(camAnim.fromPos, camAnim.toPos, ease);
      controls.target.lerpVectors(camAnim.fromTarget, camAnim.toTarget, ease);
      updatingControls = true;
      controls.update();
      updatingControls = false;
      if (t >= 1) camAnim = null;
    } else if (controls && controls.enableDamping) {
      updatingControls = true;
      controls.update();
      updatingControls = false;
    }
    const { activePos, activeKind } = updateVisuals(nowMs);
    renderer.render(scene, camera);
    updateHUD(activePos, activeKind);
  }

  function loop(nowMs) {
    if (!ready || panel.hidden || document.hidden) {
      rafId = 0;
      return;
    }
    paint(nowMs);
    rafId = requestAnimationFrame(loop);
  }

  function ensureLoop() {
    if (rafId || !ready || panel.hidden || document.hidden) return;
    rafId = requestAnimationFrame(loop);
  }

  function stopLoop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function boot() {
    if (!panel.hidden && !ready) build();
    if (!panel.hidden && ready) {
      resize();
      if (pending) apply(pending);
      ensureLoop();
    } else if (panel.hidden) {
      stopLoop();
    }
  }

  host.addEventListener('cb-step', event => apply(event.detail));
  new MutationObserver(boot).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopLoop();
    else if (!panel.hidden) ensureLoop();
  });
  if (!panel.hidden) boot();
})();
