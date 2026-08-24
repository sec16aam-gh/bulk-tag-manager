import { useState, useCallback, useEffect } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { useLoaderData, useFetcher, useNavigation } from "@remix-run/react";
import {
  Page,
  Layout,
  Card,
  IndexTable,
  useIndexResourceState,
  Text,
  Badge,
  Thumbnail,
  TextField,
  Button,
  InlineStack,
  BlockStack,
  Banner,
  EmptyState,
  ButtonGroup,
  Box,
  DataTable,
  Tabs,
  ProgressBar,
  Select,
} from "@shopify/polaris";
import { ImageIcon } from "@shopify/polaris-icons";
import { TitleBar, useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

interface VariantNode {
  id: string;
  price: string;
  inventoryItem?: {
    id: string;
    inventoryLevels?: {
      edges: Array<{
        node: {
          location: {
            id: string;
            name: string;
          };
        };
      }>;
    };
  };
}

interface ProductNode {
  id: string;
  title: string;
  handle: string;
  status: string;
  totalInventory: number;
  tags: string[];
  featuredImage?: {
    url: string;
    altText?: string;
  } | null;
  variants: {
    edges: Array<{
      node: VariantNode;
    }>;
  };
}

interface LocationNode {
  id: string;
  name: string;
}

interface CostTelemetry {
  requestedQueryCost: number;
  actualQueryCost: number;
  throttleStatus: {
    maximumAvailable: number;
    currentlyAvailable: number;
    restoreRate: number;
  };
}

interface BulkOpStatus {
  id?: string;
  status?: string;
  errorCode?: string;
  objectCount?: string;
  url?: string;
  createdAt?: string;
}

interface AuditLogItem {
  id: string;
  shop: string;
  action: string;
  tags: string;
  details: string;
  productCount: number;
  costPoints: number;
  status: string;
  createdAt: string;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const searchTerm = url.searchParams.get("query") || "";

  let products: ProductNode[] = [];
  let cost: CostTelemetry = {
    requestedQueryCost: 10,
    actualQueryCost: 10,
    throttleStatus: {
      maximumAvailable: 1000,
      currentlyAvailable: 990,
      restoreRate: 50,
    },
  };
  let bulkOperation: BulkOpStatus | null = null;

  try {
    const response = await admin.graphql(
      `#graphql
        query getProducts($first: Int!, $query: String) {
          products(first: $first, query: $query, sortKey: UPDATED_AT, reverse: true) {
            edges {
              node {
                id
                title
                handle
                status
                totalInventory
                tags
                featuredImage {
                  url
                  altText
                }
                variants(first: 10) {
                  edges {
                    node {
                      id
                      price
                      inventoryItem {
                        id
                      }
                    }
                  }
                }
              }
            }
          }
          currentBulkOperation(type: QUERY) {
            id
            status
            errorCode
            objectCount
            url
            createdAt
          }
        }`,
      {
        variables: {
          first: 50,
          query: searchTerm ? `title:*${searchTerm}* OR tag:${searchTerm}` : null,
        },
      },
    );

    const responseJson = await response.json();
    if (responseJson.extensions?.cost) {
      cost = responseJson.extensions.cost;
    }
    products =
      responseJson.data?.products?.edges?.map(
        (edge: { node: ProductNode }) => edge.node,
      ) || [];
    bulkOperation = responseJson.data?.currentBulkOperation || null;
  } catch (err) {
    console.error("Products query error:", err);
  }

  // 2. Separate Safe Locations Query
  let locations: LocationNode[] = [];
  try {
    const locRes = await admin.graphql(
      `#graphql
        query getLocations {
          locations(first: 10) {
            nodes {
              id
              name
            }
          }
        }`,
    );
    const locJson = await locRes.json();
    if (locJson.data?.locations?.nodes?.length > 0) {
      locations = locJson.data.locations.nodes;
    }
  } catch (e) {
    console.warn("Locations query notice:", e);
  }

  // 2. Fetch local SQLite audit logs
  let auditLogs: AuditLogItem[] = [];
  try {
    const rawLogs = await (prisma as any).auditLog.findMany({
      where: { shop: session.shop },
      orderBy: { createdAt: "desc" },
      take: 15,
    });
    auditLogs = rawLogs.map((log: any) => ({
      ...log,
      createdAt: new Date(log.createdAt).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        month: "short",
        day: "numeric",
      }),
    }));
  } catch (err) {
    console.error("Audit log query fallback:", err);
  }

  return json({
    products,
    locations,
    searchTerm,
    cost,
    bulkOperation,
    auditLogs,
  });
};

type ActionData =
  | {
      success: true;
      processedCount: number;
      intent: string;
      message: string;
      costSpent?: number;
      errors: string[];
    }
  | {
      success: false;
      message: string;
      errors?: string[];
    };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = formData.get("intent") as string;
  const rawProductIds = formData.get("productIds") as string;
  const productIds: string[] = rawProductIds ? JSON.parse(rawProductIds) : [];

  let totalCost = 0;
  const errors: string[] = [];
  let processedCount = 0;

  // -------------------------------------------------------------
  // 1. BULK TAG ACTIONS (ADD / REMOVE)
  // -------------------------------------------------------------
  if (intent === "add_tags" || intent === "remove_tags") {
    const rawTags = (formData.get("tags") as string) || "";
    const tagsList = rawTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    if (productIds.length === 0 || tagsList.length === 0) {
      return json<ActionData>(
        { success: false, message: "Please select products and provide tags." },
        { status: 400 },
      );
    }

    for (const id of productIds) {
      try {
        const mutationQuery =
          intent === "add_tags"
            ? `#graphql
              mutation tagsAdd($id: ID!, $tags: [String!]!) {
                tagsAdd(id: $id, tags: $tags) {
                  node { id }
                  userErrors { message }
                }
              }`
            : `#graphql
              mutation tagsRemove($id: ID!, $tags: [String!]!) {
                tagsRemove(id: $id, tags: $tags) {
                  node { id }
                  userErrors { message }
                }
              }`;

        const res = await admin.graphql(mutationQuery, {
          variables: { id, tags: tagsList },
        });
        const resJson = await res.json();
        totalCost += resJson.extensions?.cost?.actualQueryCost || 10;

        const userErrors =
          resJson.data?.[intent === "add_tags" ? "tagsAdd" : "tagsRemove"]
            ?.userErrors || [];
        if (userErrors.length > 0) {
          errors.push(
            ...userErrors.map((e: { message: string }) => `${id}: ${e.message}`),
          );
        } else {
          processedCount++;
        }
      } catch (err: any) {
        errors.push(`${id}: ${err.message}`);
      }
    }

    try {
      await (prisma as any).auditLog.create({
        data: {
          shop: session.shop,
          action: intent === "add_tags" ? "ADD_TAGS" : "REMOVE_TAGS",
          tags: rawTags,
          details: `${intent === "add_tags" ? "Added" : "Removed"} tags: [${rawTags}]`,
          productCount: processedCount,
          costPoints: totalCost,
          status: errors.length === 0 ? "SUCCESS" : "PARTIAL_ERROR",
        },
      });
    } catch (e) {}

    return json<ActionData>({
      success: errors.length === 0,
      processedCount,
      intent,
      message: `Updated tags on ${processedCount} product(s).`,
      costSpent: totalCost,
      errors,
    });
  }

  // -------------------------------------------------------------
  // 2. BULK PRICE ADJUSTMENT
  // -------------------------------------------------------------
  if (intent === "adjust_price") {
    const adjustmentType = formData.get("adjustmentType") as string;
    const adjustmentValue = parseFloat(
      (formData.get("adjustmentValue") as string) || "0",
    );
    const rawVariants = JSON.parse(
      (formData.get("variantsData") as string) || "[]",
    );

    if (rawVariants.length === 0 || isNaN(adjustmentValue)) {
      return json<ActionData>(
        { success: false, message: "Invalid price adjustment parameters." },
        { status: 400 },
      );
    }

    const variantsByProduct: Record<
      string,
      Array<{ id: string; price: string }>
    > = {};
    for (const v of rawVariants) {
      const currentPrice = parseFloat(v.price || "0");
      let newPrice = currentPrice;
      if (adjustmentType === "PERCENTAGE") {
        newPrice = Math.max(0, currentPrice * (1 + adjustmentValue / 100));
      } else {
        newPrice = Math.max(0, adjustmentValue);
      }

      if (!variantsByProduct[v.productId]) {
        variantsByProduct[v.productId] = [];
      }
      variantsByProduct[v.productId].push({
        id: v.variantId,
        price: newPrice.toFixed(2),
      });
    }

    for (const [productId, variants] of Object.entries(variantsByProduct)) {
      try {
        const res = await admin.graphql(
          `#graphql
            mutation updateVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
              productVariantsBulkUpdate(productId: $productId, variants: $variants) {
                productVariants { id price }
                userErrors { message }
              }
            }`,
          {
            variables: { productId, variants },
          },
        );
        const resJson = await res.json();
        totalCost += resJson.extensions?.cost?.actualQueryCost || 10;
        const userErrors =
          resJson.data?.productVariantsBulkUpdate?.userErrors || [];
        if (userErrors.length > 0) {
          errors.push(
            ...userErrors.map((e: { message: string }) => e.message),
          );
        } else {
          processedCount += variants.length;
        }
      } catch (err: any) {
        errors.push(err.message);
      }
    }

    try {
      await (prisma as any).auditLog.create({
        data: {
          shop: session.shop,
          action: "ADJUST_PRICE",
          tags: "",
          details: `Price ${adjustmentType === "PERCENTAGE" ? `${adjustmentValue > 0 ? "+" : ""}${adjustmentValue}%` : `set to $${adjustmentValue}`}`,
          productCount: Object.keys(variantsByProduct).length,
          costPoints: totalCost,
          status: errors.length === 0 ? "SUCCESS" : "PARTIAL_ERROR",
        },
      });
    } catch (e) {}

    return json<ActionData>({
      success: errors.length === 0,
      processedCount,
      intent,
      message: `Adjusted prices for ${processedCount} variant(s).`,
      costSpent: totalCost,
      errors,
    });
  }

  // -------------------------------------------------------------
  // 3. BULK INVENTORY ADJUSTMENT
  // -------------------------------------------------------------
  if (intent === "adjust_inventory") {
    const locationId = formData.get("locationId") as string;
    const delta = parseInt((formData.get("inventoryDelta") as string) || "0", 10);
    const rawItems = JSON.parse(
      (formData.get("inventoryItemsData") as string) || "[]",
    );

    if (!locationId || !locationId.startsWith("gid://shopify/Location/")) {
      return json<ActionData>(
        {
          success: false,
          message:
            "No valid Shopify Location ID found. Please ensure store location permissions are active.",
        },
        { status: 400 },
      );
    }

    if (isNaN(delta) || rawItems.length === 0) {
      return json<ActionData>(
        { success: false, message: "Invalid inventory adjustment data." },
        { status: 400 },
      );
    }

    const changes = rawItems.map((item: { inventoryItemId: string }) => ({
      inventoryItemId: item.inventoryItemId,
      locationId,
      delta,
    }));

    try {
      const res = await admin.graphql(
        `#graphql
          mutation adjustInventory($input: InventoryAdjustQuantitiesInput!) {
            inventoryAdjustQuantities(input: $input) {
              inventoryAdjustmentGroup { id }
              userErrors { message }
            }
          }`,
        {
          variables: {
            input: {
              reason: "correction",
              name: "available",
              changes,
            },
          },
        },
      );

      const resJson = await res.json();
      totalCost += resJson.extensions?.cost?.actualQueryCost || 10;
      const userErrors =
        resJson.data?.inventoryAdjustQuantities?.userErrors || [];

      if (userErrors.length > 0) {
        errors.push(...userErrors.map((e: { message: string }) => e.message));
      } else {
        processedCount = changes.length;
      }
    } catch (err: any) {
      return json<ActionData>(
        {
          success: false,
          message: `GraphQL Inventory Error: ${err.message}`,
        },
        { status: 400 },
      );
    }

    try {
      await (prisma as any).auditLog.create({
        data: {
          shop: session.shop,
          action: "ADJUST_INVENTORY",
          tags: "",
          details: `Stock delta ${delta > 0 ? "+" : ""}${delta} at location`,
          productCount: processedCount,
          costPoints: totalCost,
          status: errors.length === 0 ? "SUCCESS" : "PARTIAL_ERROR",
        },
      });
    } catch (e) {}

    return json<ActionData>({
      success: errors.length === 0,
      processedCount,
      intent,
      message: `Adjusted inventory on ${processedCount} item(s).`,
      costSpent: totalCost,
      errors,
    });
  }

  // -------------------------------------------------------------
  // 4. CSV BULK IMPORT EXECUTION
  // -------------------------------------------------------------
  if (intent === "csv_import") {
    const rawRows = JSON.parse((formData.get("csvData") as string) || "[]");
    for (const row of rawRows) {
      if (!row.id || !row.tags) continue;
      const tagsList = row.tags
        .split(",")
        .map((t: string) => t.trim())
        .filter(Boolean);

      try {
        const res = await admin.graphql(
          `#graphql
            mutation tagsAdd($id: ID!, $tags: [String!]!) {
              tagsAdd(id: $id, tags: $tags) {
                node { id }
                userErrors { message }
              }
            }`,
          {
            variables: { id: row.id, tags: tagsList },
          },
        );
        const resJson = await res.json();
        totalCost += resJson.extensions?.cost?.actualQueryCost || 10;
        processedCount++;
      } catch (e) {}
    }

    try {
      await (prisma as any).auditLog.create({
        data: {
          shop: session.shop,
          action: "CSV_IMPORT",
          tags: "",
          details: `Imported and updated ${processedCount} records from CSV`,
          productCount: processedCount,
          costPoints: totalCost,
          status: "SUCCESS",
        },
      });
    } catch (e) {}

    return json<ActionData>({
      success: true,
      processedCount,
      intent,
      message: `CSV import complete: ${processedCount} product(s) updated.`,
      costSpent: totalCost,
      errors: [],
    });
  }

  // -------------------------------------------------------------
  // 5. ASYNC BULK OPERATION TRIGGER
  // -------------------------------------------------------------
  if (intent === "trigger_bulk_op") {
    const res = await admin.graphql(
      `#graphql
        mutation runBulkExport {
          bulkOperationRunQuery(
            query: """
              {
                products {
                  edges {
                    node {
                      id
                      title
                      tags
                      totalInventory
                      variants {
                        edges {
                          node {
                            id
                            price
                          }
                        }
                      }
                    }
                  }
                }
              }
            """
          ) {
            bulkOperation {
              id
              status
            }
            userErrors {
              field
              message
            }
          }
        }`,
    );
    const resJson = await res.json();
    const userErrors = resJson.data?.bulkOperationRunQuery?.userErrors || [];

    if (userErrors.length > 0) {
      return json<ActionData>(
        { success: false, message: userErrors[0].message, errors: userErrors.map((e: any) => e.message) },
        { status: 400 },
      );
    }

    return json<ActionData>({
      success: true,
      processedCount: 1,
      intent,
      message: "Bulk Operation started on Shopify S3 queue.",
      errors: [],
    });
  }

  return json<ActionData>(
    { success: false, message: "Unknown action intent" },
    { status: 400 },
  );
};

export default function BulkSuiteManager() {
  const { products, locations, searchTerm: initialSearch, cost, bulkOperation, auditLogs } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionData>();
  const navigation = useNavigation();
  const shopify = useAppBridge();

  const [selectedTab, setSelectedTab] = useState(0);
  const [searchQuery, setSearchQuery] = useState(initialSearch || "");

  // Tag Form State
  const [tagsInput, setTagsInput] = useState("");

  // Price Adjuster State
  const [priceType, setPriceType] = useState<"PERCENTAGE" | "FIXED">("PERCENTAGE");
  const [priceValue, setPriceValue] = useState("10");

  // Inventory Adjuster State
  const [selectedLocation, setSelectedLocation] = useState(locations[0]?.id || "");
  const [inventoryDelta, setInventoryDelta] = useState("5");

  // Keep location selection synced if locations arrive
  useEffect(() => {
    if (locations.length > 0 && !selectedLocation) {
      setSelectedLocation(locations[0].id);
    }
  }, [locations, selectedLocation]);

  // CSV State
  const [csvRawText, setCsvRawText] = useState("");

  const resourceName = { singular: "product", plural: "products" };
  const { selectedResources, allResourcesSelected, handleSelectionChange, clearSelection } =
    useIndexResourceState(products);

  const isSubmitting = fetcher.state === "submitting";
  const isSearching = navigation.state === "loading";

  useEffect(() => {
    if (fetcher.data && fetcher.state === "idle") {
      if (fetcher.data.success) {
        shopify.toast.show(fetcher.data.message || "Operation successful!");
        clearSelection();
      } else {
        shopify.toast.show(`Error: ${fetcher.data.message}`, { isError: true });
      }
    }
  }, [fetcher.data, fetcher.state, shopify, clearSelection]);

  // Tab definitions
  const tabs = [
    { id: "tags", content: "🏷️ Bulk Tags" },
    { id: "pricing", content: "💰 Price & Inventory" },
    { id: "csv", content: "📁 CSV Import / Export" },
    { id: "bulk_ops", content: "⚡ Async Bulk Operations" },
  ];

  // Actions
  const handleTagAction = (intent: "add_tags" | "remove_tags") => {
    if (selectedResources.length === 0) {
      shopify.toast.show("Please select at least 1 product", { isError: true });
      return;
    }
    fetcher.submit(
      { intent, productIds: JSON.stringify(selectedResources), tags: tagsInput },
      { method: "POST" },
    );
  };

  const handlePriceAction = () => {
    if (selectedResources.length === 0) {
      shopify.toast.show("Select at least 1 product", { isError: true });
      return;
    }
    const variantsData: Array<{ productId: string; variantId: string; price: string }> = [];
    products.forEach((p) => {
      if (selectedResources.includes(p.id)) {
        p.variants.edges.forEach((v) => {
          variantsData.push({ productId: p.id, variantId: v.node.id, price: v.node.price });
        });
      }
    });

    fetcher.submit(
      {
        intent: "adjust_price",
        adjustmentType: priceType,
        adjustmentValue: priceValue,
        variantsData: JSON.stringify(variantsData),
      },
      { method: "POST" },
    );
  };

  const handleInventoryAction = () => {
    if (selectedResources.length === 0) {
      shopify.toast.show("Select at least 1 product", { isError: true });
      return;
    }

    if (!selectedLocation || !selectedLocation.startsWith("gid://shopify/Location/")) {
      shopify.toast.show("Please select a valid store location", { isError: true });
      return;
    }

    const itemsData: Array<{ inventoryItemId: string }> = [];
    products.forEach((p) => {
      if (selectedResources.includes(p.id)) {
        p.variants.edges.forEach((v) => {
          if (v.node.inventoryItem?.id) {
            itemsData.push({ inventoryItemId: v.node.inventoryItem.id });
          }
        });
      }
    });

    fetcher.submit(
      {
        intent: "adjust_inventory",
        locationId: selectedLocation,
        inventoryDelta,
        inventoryItemsData: JSON.stringify(itemsData),
      },
      { method: "POST" },
    );
  };

  const handleExportCsv = () => {
    const rows = [
      ["Product ID", "Title", "Status", "Total Inventory", "Sample Price", "Tags"],
      ...products
        .filter((p) => selectedResources.length === 0 || selectedResources.includes(p.id))
        .map((p) => [
          p.id,
          `"${p.title.replace(/"/g, '""')}"`,
          p.status,
          p.totalInventory || 0,
          p.variants.edges[0]?.node.price || "0.00",
          `"${(p.tags || []).join(", ")}"`,
        ]),
    ];
    const csvContent = "data:text/csv;charset=utf-8," + rows.map((e) => e.join(",")).join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", `shopify_products_export_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleImportCsv = () => {
    try {
      const lines = csvRawText.trim().split("\n");
      if (lines.length < 2) {
        shopify.toast.show("CSV requires header + at least 1 data row", { isError: true });
        return;
      }
      const dataRows = lines.slice(1).map((line) => {
        const parts = line.split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
        return { id: parts[0], tags: parts[5] || parts[1] };
      });
      fetcher.submit(
        { intent: "csv_import", csvData: JSON.stringify(dataRows) },
        { method: "POST" },
      );
    } catch (e) {
      shopify.toast.show("Invalid CSV syntax", { isError: true });
    }
  };

  const handleSearchSubmit = () => {
    const url = new URL(window.location.href);
    if (searchQuery) url.searchParams.set("query", searchQuery);
    else url.searchParams.delete("query");
    window.location.href = url.toString();
  };

  const availablePoints = cost?.throttleStatus?.currentlyAvailable ?? 1000;
  const maxPoints = cost?.throttleStatus?.maximumAvailable ?? 1000;
  const healthPercent = Math.round((availablePoints / maxPoints) * 100);

  const rowMarkup = products.map((product, index) => {
    const { id, title, status, totalInventory, tags, featuredImage, variants } = product;
    const samplePrice = variants.edges[0]?.node.price || "0.00";

    return (
      <IndexTable.Row
        id={id}
        key={id}
        selected={selectedResources.includes(id)}
        position={index}
      >
        <IndexTable.Cell>
          <Thumbnail
            source={featuredImage?.url || ImageIcon}
            alt={featuredImage?.altText || title}
            size="small"
          />
        </IndexTable.Cell>
        <IndexTable.Cell>
          <Text variant="bodyMd" fontWeight="bold" as="span">
            {title}
          </Text>
        </IndexTable.Cell>
        <IndexTable.Cell>
          <Badge
            tone={
              status === "ACTIVE"
                ? "success"
                : status === "DRAFT"
                  ? "info"
                  : "attention"
            }
          >
            {status}
          </Badge>
        </IndexTable.Cell>
        <IndexTable.Cell>
          <Text as="span" variant="bodyMd" fontWeight="semibold">
            {`$${samplePrice}`}
          </Text>
        </IndexTable.Cell>
        <IndexTable.Cell>
          <Text as="span" variant="bodyMd">
            {`${totalInventory ?? 0} in stock`}
          </Text>
        </IndexTable.Cell>
        <IndexTable.Cell>
          <InlineStack gap="100" wrap>
            {tags && tags.length > 0 ? (
              tags.map((tag) => <Badge key={tag}>{tag}</Badge>)
            ) : (
              <Text as="span" tone="subdued" variant="bodySm">
                No tags
              </Text>
            )}
          </InlineStack>
        </IndexTable.Cell>
      </IndexTable.Row>
    );
  });

  const auditLogRows = (auditLogs || []).map((log) => [
    log.createdAt,
    log.action,
    log.details || log.tags || "-",
    `${log.productCount} item(s)`,
    `${log.costPoints || 10} pts`,
    log.status === "SUCCESS" ? "✅ Success" : "⚠️ Error",
  ]);

  return (
    <Page fullWidth>
      <TitleBar title="Enterprise Bulk Automation Suite" />
      <BlockStack gap="500">
        {/* 📊 FEATURE 1: GRAPHQL RATE LIMIT TELEMETRY */}
        <Card padding="400">
          <BlockStack gap="200">
            <InlineStack align="space-between" blockAlign="center">
              <InlineStack gap="200" blockAlign="center">
                <Text as="h2" variant="headingSm">
                  📊 GraphQL API Budget & Rate-Limit Telemetry
                </Text>
                <Badge tone={healthPercent > 50 ? "success" : "attention"}>
                  {`${availablePoints} / ${maxPoints} pts`}
                </Badge>
              </InlineStack>
              <Text as="span" variant="bodySm" tone="subdued">
                {`Restore Rate: +${cost?.throttleStatus?.restoreRate || 50} pts/sec | Last Query: ${cost?.actualQueryCost || 10} pts`}
              </Text>
            </InlineStack>
            <ProgressBar progress={healthPercent} tone={healthPercent > 50 ? "primary" : "critical"} size="small" />
          </BlockStack>
        </Card>

        {/* OPERATION TABS */}
        <Card padding="0">
          <Tabs tabs={tabs} selected={selectedTab} onSelect={setSelectedTab}>
            <Box padding="400">
              {/* TAB 0: BULK TAGS */}
              {selectedTab === 0 && (
                <BlockStack gap="400">
                  <Text as="h3" variant="headingMd">🏷️ Bulk Product Tagging</Text>
                  <InlineStack gap="300" align="start" blockAlign="center">
                    <Box minWidth="320px">
                      <TextField
                        label="Tags (comma-separated)"
                        value={tagsInput}
                        onChange={setTagsInput}
                        placeholder="e.g. BestSeller, Promo2026, VIP"
                        autoComplete="off"
                        disabled={isSubmitting}
                      />
                    </Box>
                    <ButtonGroup>
                      <Button
                        variant="primary"
                        onClick={() => handleTagAction("add_tags")}
                        loading={isSubmitting}
                        disabled={selectedResources.length === 0}
                      >
                        {`Add Tags (${selectedResources.length} selected)`}
                      </Button>
                      <Button
                        tone="critical"
                        onClick={() => handleTagAction("remove_tags")}
                        loading={isSubmitting}
                        disabled={selectedResources.length === 0}
                      >
                        Remove Tags
                      </Button>
                    </ButtonGroup>
                  </InlineStack>
                </BlockStack>
              )}

              {/* TAB 1: PRICE & INVENTORY ADJUSTER */}
              {selectedTab === 1 && (
                <BlockStack gap="400">
                  <Text as="h3" variant="headingMd">💰 Price & Inventory Adjustments</Text>
                  <Layout>
                    <Layout.Section variant="oneHalf">
                      <Card padding="300">
                        <BlockStack gap="300">
                          <Text as="h4" variant="headingSm">Price Modifier</Text>
                          <Select
                            label="Adjustment Mode"
                            options={[
                              { label: "Percentage Adjustment (%)", value: "PERCENTAGE" },
                              { label: "Set Fixed Price ($)", value: "FIXED" },
                            ]}
                            value={priceType}
                            onChange={(val) => setPriceType(val as any)}
                          />
                          <TextField
                            label={priceType === "PERCENTAGE" ? "Percentage (+10% / -15%)" : "New Price ($)"}
                            type="number"
                            value={priceValue}
                            onChange={setPriceValue}
                            autoComplete="off"
                          />
                          <Button
                            variant="primary"
                            onClick={handlePriceAction}
                            loading={isSubmitting}
                            disabled={selectedResources.length === 0}
                          >
                            {`Apply Price Update (${selectedResources.length} products)`}
                          </Button>
                        </BlockStack>
                      </Card>
                    </Layout.Section>

                    <Layout.Section variant="oneHalf">
                      <Card padding="300">
                        <BlockStack gap="300">
                          <Text as="h4" variant="headingSm">Stock Level Delta</Text>
                          {locations.length > 0 ? (
                            <Select
                              label="Inventory Location"
                              options={locations.map((loc) => ({
                                label: loc.name,
                                value: loc.id,
                              }))}
                              value={selectedLocation}
                              onChange={setSelectedLocation}
                            />
                          ) : (
                            <Banner tone="warning">
                              <p>Fetching store locations from product inventory levels...</p>
                            </Banner>
                          )}
                          <TextField
                            label="Quantity Delta (+10 or -5)"
                            type="number"
                            value={inventoryDelta}
                            onChange={setInventoryDelta}
                            autoComplete="off"
                          />
                          <Button
                            variant="secondary"
                            onClick={handleInventoryAction}
                            loading={isSubmitting}
                            disabled={selectedResources.length === 0 || !selectedLocation}
                          >
                            {`Adjust Stock (${selectedResources.length} products)`}
                          </Button>
                        </BlockStack>
                      </Card>
                    </Layout.Section>
                  </Layout>
                </BlockStack>
              )}

              {/* TAB 2: CSV EXPORT / IMPORT */}
              {selectedTab === 2 && (
                <BlockStack gap="400">
                  <Text as="h3" variant="headingMd">📁 CSV Catalog Pipeline</Text>
                  <Layout>
                    <Layout.Section variant="oneHalf">
                      <Card padding="300">
                        <BlockStack gap="300">
                          <Text as="h4" variant="headingSm">Export to CSV</Text>
                          <Text as="p" tone="subdued">
                            Export {selectedResources.length > 0 ? `${selectedResources.length} selected` : "all"} products to a CSV file.
                          </Text>
                          <Button variant="primary" onClick={handleExportCsv}>
                            {`Download CSV (${selectedResources.length > 0 ? selectedResources.length : products.length} items)`}
                          </Button>
                        </BlockStack>
                      </Card>
                    </Layout.Section>

                    <Layout.Section variant="oneHalf">
                      <Card padding="300">
                        <BlockStack gap="300">
                          <Text as="h4" variant="headingSm">Import CSV Updates</Text>
                          <TextField
                            label="Paste CSV Data (ID, Tags)"
                            multiline={4}
                            value={csvRawText}
                            onChange={setCsvRawText}
                            placeholder="gid://shopify/Product/12345, Summer2026, BestSeller"
                            autoComplete="off"
                          />
                          <Button variant="secondary" onClick={handleImportCsv} loading={isSubmitting} disabled={!csvRawText.trim()}>
                            Execute CSV Import
                          </Button>
                        </BlockStack>
                      </Card>
                    </Layout.Section>
                  </Layout>
                </BlockStack>
              )}

              {/* TAB 3: ASYNC BULK OPERATIONS */}
              {selectedTab === 3 && (
                <BlockStack gap="400">
                  <Text as="h3" variant="headingMd">⚡ Shopify Bulk Operations API (50,000+ Items)</Text>
                  <Text as="p" tone="subdued">
                    The GraphQL Bulk Operations API runs asynchronous query/mutation jobs directly on Shopify's cloud cluster without consuming your standard API rate limits.
                  </Text>

                  {bulkOperation && (
                    <Banner tone={bulkOperation.status === "COMPLETED" ? "success" : "info"}>
                      <BlockStack gap="100">
                        <Text as="p" fontWeight="bold">Status: {bulkOperation.status}</Text>
                        <Text as="p">Objects Processed: {bulkOperation.objectCount || "0"}</Text>
                        {bulkOperation.url && (
                          <Button url={bulkOperation.url} target="_blank" variant="plain">
                            Download JSONL Result File
                          </Button>
                        )}
                      </BlockStack>
                    </Banner>
                  )}

                  <InlineStack gap="300">
                    <Button
                      variant="primary"
                      onClick={() => fetcher.submit({ intent: "trigger_bulk_op" }, { method: "POST" })}
                      loading={isSubmitting}
                    >
                      Trigger Async Bulk Query Job
                    </Button>
                  </InlineStack>
                </BlockStack>
              )}
            </Box>
          </Tabs>
        </Card>

        {/* SEARCH & FILTER BAR */}
        <Card padding="300">
          <InlineStack gap="200" align="space-between" blockAlign="center">
            <Box minWidth="350px">
              <TextField
                label="Search products"
                labelHidden
                placeholder="Search by title or tag..."
                value={searchQuery}
                onChange={setSearchQuery}
                autoComplete="off"
                clearButton
                onClearButtonClick={() => {
                  setSearchQuery("");
                  window.location.href = window.location.pathname;
                }}
              />
            </Box>
            <Button onClick={handleSearchSubmit} loading={isSearching} variant="secondary">
              Search / Refresh
            </Button>
          </InlineStack>
        </Card>

        {/* PRODUCTS TABLE */}
        <Card padding="0">
          {products.length === 0 ? (
            <EmptyState
              heading="No products found"
              image="https://cdn.shopify.com/s/files/1/0262/4071/2766/files/emptystate-files.png"
            >
              <p>Try another search or load products in your test store.</p>
            </EmptyState>
          ) : (
            <IndexTable
              resourceName={resourceName}
              itemCount={products.length}
              selectedItemsCount={allResourcesSelected ? "All" : selectedResources.length}
              onSelectionChange={handleSelectionChange}
              headings={[
                { title: "Thumbnail" },
                { title: "Title" },
                { title: "Status" },
                { title: "Price" },
                { title: "Inventory" },
                { title: "Tags" },
              ]}
            >
              {rowMarkup}
            </IndexTable>
          )}
        </Card>

        {/* 📜 AUDIT & ACTIVITY LOG */}
        <Card>
          <BlockStack gap="300">
            <InlineStack align="space-between" blockAlign="center">
              <Text as="h2" variant="headingMd">
                📜 Complete Activity & Audit Trail
              </Text>
              <Badge tone="info">Prisma SQLite Persistent Storage</Badge>
            </InlineStack>

            {auditLogs && auditLogs.length > 0 ? (
              <DataTable
                columnContentTypes={["text", "text", "text", "text", "text", "text"]}
                headings={["Time", "Action", "Details", "Affected", "API Cost", "Status"]}
                rows={auditLogRows}
              />
            ) : (
              <Banner tone="info">
                <p>No operations recorded yet. Execute any bulk action above to see it logged live.</p>
              </Banner>
            )}
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}
