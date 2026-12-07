import cytoscape, { type Core } from "cytoscape";
import { Loader2, Maximize2, Network, RefreshCw, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { MemoryGraphEdge, MemoryGraphNode } from "../api/types";

type GraphLayoutName = "cose" | "concentric" | "circle" | "grid";

const LABEL_COLORS: Record<string, { bg: string; border: string; badge: string; labelZh: string }> = {
  FamilyMember: { bg: "#2563EB", border: "#1D4ED8", badge: "bg-[#EEF3FC] text-[#1D4ED8]", labelZh: "家庭成员" },
  HealthCondition: { bg: "#E11D48", border: "#BE123C", badge: "bg-[#FFF1F2] text-[#BE123C]", labelZh: "健康/诊断" },
  Medication: { bg: "#D97706", border: "#B45309", badge: "bg-[#FFFBEB] text-[#B45309]", labelZh: "用药" },
  Allergy: { bg: "#DC2626", border: "#991B1B", badge: "bg-[#FEF2F2] text-[#991B1B]", labelZh: "过敏原" },
  AssetOrPolicy: { bg: "#7C3AED", border: "#6D28D9", badge: "bg-[#F5F3FF] text-[#6D28D9]", labelZh: "保单/资产" },
  HomeDevice: { bg: "#0D9488", border: "#0F766E", badge: "bg-[#F0FDFA] text-[#0F766E]", labelZh: "家居设备" },
  OrganizationOrPlace: { bg: "#475569", border: "#334155", badge: "bg-[#F1F5F9] text-[#334155]", labelZh: "机构/地点" },
  MilestoneEvent: { bg: "#059669", border: "#047857", badge: "bg-[#ECFDF5] text-[#047857]", labelZh: "重要事件" },
  Entity: { bg: "#4F46E5", border: "#4338CA", badge: "bg-[#EEF2FF] text-[#4338CA]", labelZh: "实体" },
};

function primaryLabel(labels: string[]): string {
  for (const l of labels) {
    if (l !== "Entity" && LABEL_COLORS[l]) return l;
  }
  return "Entity";
}

interface KnowledgeGraphCanvasProps {
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  isLoading: boolean;
  isFetching: boolean;
  graphReady: boolean;
  onRefresh: () => void;
}

export function KnowledgeGraphCanvas({
  nodes,
  edges,
  isLoading,
  isFetching,
  graphReady,
  onRefresh,
}: KnowledgeGraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cyRef = useRef<Core | null>(null);

  const [layout, setLayout] = useState<GraphLayoutName>("cose");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedNode, setSelectedNode] = useState<MemoryGraphNode | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<MemoryGraphEdge | null>(null);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.uuid, n])), [nodes]);
  const edgeMap = useMemo(() => new Map(edges.map((e) => [e.uuid, e])), [edges]);

  // Build valid Cytoscape elements (ensure every edge references an existing node)
  const elements = useMemo(() => {
    const out: cytoscape.ElementDefinition[] = [];
    const presentNodeIds = new Set<string>();

    for (const n of nodes) {
      if (!n.uuid) continue;
      presentNodeIds.add(n.uuid);
      const pLabel = primaryLabel(n.labels);
      const palette = LABEL_COLORS[pLabel] ?? LABEL_COLORS.Entity!;
      out.push({
        data: {
          id: n.uuid,
          label: n.name || n.uuid.slice(0, 8),
          primaryLabel: pLabel,
          bg: palette.bg,
          border: palette.border,
          summary: n.summary,
        },
      });
    }

    for (const e of edges) {
      if (!e.uuid || !e.source_node_uuid || !e.target_node_uuid) continue;
      if (!presentNodeIds.has(e.source_node_uuid)) {
        presentNodeIds.add(e.source_node_uuid);
        out.push({
          data: {
            id: e.source_node_uuid,
            label: e.source_name || e.source_node_uuid.slice(0, 8),
            primaryLabel: "Entity",
            bg: LABEL_COLORS.Entity!.bg,
            border: LABEL_COLORS.Entity!.border,
            summary: "",
          },
        });
      }
      if (!presentNodeIds.has(e.target_node_uuid)) {
        presentNodeIds.add(e.target_node_uuid);
        out.push({
          data: {
            id: e.target_node_uuid,
            label: e.target_name || e.target_node_uuid.slice(0, 8),
            primaryLabel: "Entity",
            bg: LABEL_COLORS.Entity!.bg,
            border: LABEL_COLORS.Entity!.border,
            summary: "",
          },
        });
      }
      out.push({
        data: {
          id: `edge_${e.uuid}`,
          edgeUuid: e.uuid,
          source: e.source_node_uuid,
          target: e.target_node_uuid,
          label: e.name || "RELATES_TO",
          invalid: Boolean(e.invalid_at),
        },
      });
    }
    return out;
  }, [nodes, edges]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    if (cyRef.current) {
      cyRef.current.destroy();
      cyRef.current = null;
    }

    if (elements.length === 0) return;

    const cy = cytoscape({
      container,
      elements,
      minZoom: 0.25,
      maxZoom: 3,
      wheelSensitivity: 0.25,
      style: [
        {
          selector: "node",
          style: {
            "background-color": "data(bg)",
            "border-color": "data(border)",
            "border-width": 2,
            label: "data(label)",
            color: "#141923",
            "font-size": 11,
            "font-weight": 600,
            "text-valign": "bottom",
            "text-margin-y": 6,
            "text-background-color": "#FFFFFF",
            "text-background-opacity": 0.85,
            "text-background-padding": "2px",
            "text-background-shape": "roundrectangle",
            width: 34,
            height: 34,
          },
        },
        {
          selector: "node:selected",
          style: {
            "border-width": 4,
            "border-color": "#0F172A",
            width: 40,
            height: 40,
          },
        },
        {
          selector: "node.dimmed",
          style: {
            opacity: 0.22,
          },
        },
        {
          selector: "node.highlighted",
          style: {
            "border-width": 4,
            "border-color": "#F59E0B",
          },
        },
        {
          selector: "edge",
          style: {
            width: 1.8,
            "line-color": "#94A3B8",
            "target-arrow-color": "#94A3B8",
            "target-arrow-shape": "triangle",
            "curve-style": "bezier",
            label: "data(label)",
            "font-size": 9,
            color: "#475569",
            "text-rotation": "autorotate",
            "text-margin-y": -8,
            "text-background-color": "#FFFFFF",
            "text-background-opacity": 0.85,
            "text-background-padding": "2px",
          },
        },
        {
          selector: "edge[?invalid]",
          style: {
            "line-style": "dashed",
            "line-color": "#CBD5E1",
            "target-arrow-color": "#CBD5E1",
          },
        },
        {
          selector: "edge:selected",
          style: {
            width: 3,
            "line-color": "#1D4ED8",
            "target-arrow-color": "#1D4ED8",
            color: "#1D4ED8",
          },
        },
        {
          selector: "edge.dimmed",
          style: {
            opacity: 0.15,
          },
        },
      ],
      layout:
        layout === "cose"
          ? {
              name: "cose",
              animate: false,
              padding: 40,
              nodeRepulsion: () => 8000,
              idealEdgeLength: () => 110,
            }
          : {
              name: layout,
              animate: false,
              padding: 40,
            },
    });

    cy.on("tap", "node", (evt) => {
      const id = String(evt.target.id());
      setSelectedEdge(null);
      setSelectedNode(nodeMap.get(id) ?? null);
    });

    cy.on("tap", "edge", (evt) => {
      const edgeUuid = String(evt.target.data("edgeUuid") ?? "");
      setSelectedNode(null);
      setSelectedEdge(edgeMap.get(edgeUuid) ?? null);
    });

    cy.on("tap", (evt) => {
      if (evt.target === cy) {
        setSelectedNode(null);
        setSelectedEdge(null);
      }
    });

    cyRef.current = cy;
    return () => {
      cy.destroy();
      cyRef.current = null;
    };
  }, [elements, layout, nodeMap, edgeMap]);

  // Live highlight search inside Cytoscape graph
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    const q = searchQuery.trim().toLowerCase();
    cy.elements().removeClass("dimmed highlighted");
    if (!q) return;

    const matchedNodes = cy.nodes().filter((n) => {
      const label = String(n.data("label") ?? "").toLowerCase();
      const summary = String(n.data("summary") ?? "").toLowerCase();
      return label.includes(q) || summary.includes(q);
    });

    const connected = matchedNodes.union(matchedNodes.connectedEdges()).union(matchedNodes.neighborhood());
    cy.elements().not(connected).addClass("dimmed");
    matchedNodes.addClass("highlighted");
    if (matchedNodes.length > 0) {
      cy.fit(connected, 50);
    }
  }, [searchQuery]);

  const handleFit = () => {
    cyRef.current?.fit(undefined, 40);
  };

  const connectedEdgesForSelectedNode = useMemo(() => {
    if (!selectedNode) return [];
    return edges.filter(
      (e) => e.source_node_uuid === selectedNode.uuid || e.target_node_uuid === selectedNode.uuid,
    );
  }, [selectedNode, edges]);

  return (
    <div className="rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Network className="h-4 w-4 text-[#1D4ED8]" />
          <div>
            <h3 className="text-xs font-semibold text-[#141923]">
              Graphiti 知识图谱交互画布（Cytoscape.js）
            </h3>
            <p className="text-[11px] text-[#64748B]">
              当前图谱：{nodes.length} 个实体节点 · {edges.length} 条语义关系边（点击节点或连线查看详情，滚轮缩放，拖拽平移）
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[#94A3B8]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="检索节点..."
              className="w-36 rounded-md border border-[#CBD4E1] bg-white py-1 pl-6 pr-2 text-[11px] text-[#141923] placeholder:text-[#94A3B8] focus:border-[#1D4ED8] focus:outline-none"
            />
          </div>

          <select
            value={layout}
            onChange={(e) => setLayout(e.target.value as GraphLayoutName)}
            className="rounded-md border border-[#CBD4E1] bg-white px-2 py-1 text-[11px] text-[#374151] focus:border-[#1D4ED8] focus:outline-none"
          >
            <option value="cose">力导向布局</option>
            <option value="concentric">同心圆布局</option>
            <option value="circle">环形布局</option>
            <option value="grid">网格布局</option>
          </select>

          <button
            type="button"
            onClick={handleFit}
            title="适应画布"
            className="inline-flex items-center gap-1 rounded-md border border-[#CBD4E1] bg-white px-2 py-1 text-[11px] font-medium text-[#374151] hover:bg-[#F8FAFC]"
          >
            <Maximize2 className="h-3 w-3" />
            适应
          </button>

          <button
            type="button"
            onClick={onRefresh}
            disabled={isFetching}
            className="inline-flex items-center gap-1 rounded-md border border-[#CBD4E1] bg-white px-2 py-1 text-[11px] font-medium text-[#374151] hover:bg-[#F8FAFC] disabled:opacity-40"
          >
            {isFetching ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            刷新图谱
          </button>
        </div>
      </div>

      {/* Ontology legend */}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {Object.entries(LABEL_COLORS).map(([key, cfg]) => (
          <span
            key={key}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${cfg.badge}`}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: cfg.bg }} />
            {cfg.labelZh}
          </span>
        ))}
      </div>

      {/* Main canvas + detail inspector */}
      <div className="mt-3 grid gap-3 lg:grid-cols-3">
        <div className="relative h-[420px] overflow-hidden rounded-lg border border-[#E2E8F0] bg-[#FAFBFD] lg:col-span-2">
          {isLoading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-[#64748B]">
              <Loader2 className="h-4 w-4 animate-spin text-[#1D4ED8]" />
              正在加载 Graphiti 知识图谱…
            </div>
          ) : !graphReady ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center text-xs text-[#64748B]">
              <p className="font-medium text-[#141923]">Graphiti / FalkorDB 当前未就绪</p>
              <p className="mt-1">请确认 `memory-service` 与 `falkordb` 容器已健康运行。</p>
            </div>
          ) : elements.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center text-xs text-[#64748B]">
              <p className="font-medium text-[#141923]">知识图谱暂时为空</p>
              <p className="mt-1">批准记忆提案或通过 `memory_remember` 写入后，待 Outbox 同步完成即可在此查看实体与关系网络。</p>
            </div>
          ) : (
            <div ref={containerRef} className="h-full w-full" />
          )}
        </div>

        <div className="flex h-[420px] flex-col overflow-y-auto rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] p-3">
          {selectedNode ? (
            <div className="space-y-2.5 text-xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-semibold text-[#141923]">{selectedNode.name}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {selectedNode.labels.map((l) => (
                      <span
                        key={l}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          LABEL_COLORS[l]?.badge ?? "bg-[#EEF2FF] text-[#4338CA]"
                        }`}
                      >
                        {LABEL_COLORS[l]?.labelZh ?? l}
                      </span>
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedNode(null)}
                  className="rounded p-0.5 text-[#64748B] hover:bg-[#E2E8F0]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              {selectedNode.summary && (
                <div className="rounded-md border border-[#E2E8F0] bg-white p-2 text-[11px] leading-relaxed text-[#374151]">
                  {selectedNode.summary}
                </div>
              )}
              <div>
                <div className="text-[11px] font-medium text-[#475569]">
                  关联关系（{connectedEdgesForSelectedNode.length}）
                </div>
                {connectedEdgesForSelectedNode.length === 0 ? (
                  <p className="mt-1 text-[11px] text-[#94A3B8]">暂无关联边</p>
                ) : (
                  <ul className="mt-1.5 space-y-1.5">
                    {connectedEdgesForSelectedNode.map((edge) => (
                      <li
                        key={edge.uuid}
                        onClick={() => {
                          setSelectedNode(null);
                          setSelectedEdge(edge);
                        }}
                        className="cursor-pointer rounded-md border border-[#E2E8F0] bg-white p-2 text-[11px] hover:border-[#93C5FD]"
                      >
                        <div className="font-medium text-[#1D4ED8]">
                          {edge.source_name} → [{edge.name}] → {edge.target_name}
                        </div>
                        <div className="mt-0.5 text-[#475569]">{edge.fact}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : selectedEdge ? (
            <div className="space-y-2.5 text-xs">
              <div className="flex items-start justify-between gap-2">
                <div className="font-semibold text-[#1D4ED8]">
                  {selectedEdge.source_name} → [{selectedEdge.name}] → {selectedEdge.target_name}
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedEdge(null)}
                  className="rounded p-0.5 text-[#64748B] hover:bg-[#E2E8F0]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="rounded-md border border-[#E2E8F0] bg-white p-2.5 text-[11px] leading-relaxed text-[#141923]">
                {selectedEdge.fact}
              </div>
              <dl className="space-y-1 text-[11px]">
                {selectedEdge.valid_at && (
                  <div className="flex justify-between">
                    <dt className="text-[#64748B]">生效时间</dt>
                    <dd className="font-mono text-[#141923]">{selectedEdge.valid_at.slice(0, 10)}</dd>
                  </div>
                )}
                {selectedEdge.invalid_at && (
                  <div className="flex justify-between">
                    <dt className="text-[#64748B]">失效时间</dt>
                    <dd className="font-mono text-[#BE123C]">{selectedEdge.invalid_at.slice(0, 10)}</dd>
                  </div>
                )}
                {selectedEdge.created_at && (
                  <div className="flex justify-between">
                    <dt className="text-[#64748B]">入图时间</dt>
                    <dd className="font-mono text-[#475569]">{selectedEdge.created_at.slice(0, 10)}</dd>
                  </div>
                )}
              </dl>
            </div>
          ) : (
            <div className="flex h-full flex-col justify-between text-xs text-[#64748B]">
              <div>
                <div className="font-medium text-[#141923]">图谱详情面板</div>
                <p className="mt-1 text-[11px] leading-relaxed">
                  点击左侧任意节点或关系边，即可查看实体摘要、双时间有效区间与关联语义事实。
                </p>
              </div>
              {edges.length > 0 && (
                <div className="mt-3">
                  <div className="text-[11px] font-medium text-[#475569]">最近语义边（点击聚焦）</div>
                  <ul className="mt-1.5 space-y-1.5">
                    {edges.slice(0, 6).map((e) => (
                      <li
                        key={e.uuid}
                        onClick={() => setSelectedEdge(e)}
                        className="cursor-pointer rounded-md border border-[#E2E8F0] bg-white p-2 text-[11px] hover:border-[#93C5FD]"
                      >
                        <div className="truncate font-medium text-[#141923]">
                          {e.source_name} · {e.name} · {e.target_name}
                        </div>
                        <div className="mt-0.5 line-clamp-2 text-[10px] text-[#64748B]">{e.fact}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
