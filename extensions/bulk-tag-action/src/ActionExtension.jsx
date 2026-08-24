import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

export default async () => {
  render(<Extension />, document.body);
};

function Extension() {
  const { close, data } = shopify;
  const [productTitle, setProductTitle] = useState("");
  const [currentTags, setCurrentTags] = useState([]);
  const [newTag, setNewTag] = useState("");
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");

  const productId = data?.selected?.[0]?.id;

  useEffect(() => {
    if (!productId) return;
    (async function getProductInfo() {
      try {
        const query = {
          query: `query Product($id: ID!) {
            product(id: $id) {
              title
              tags
            }
          }`,
          variables: { id: productId },
        };

        const res = await fetch("shopify:admin/api/graphql.json", {
          method: "POST",
          body: JSON.stringify(query),
        });

        const json = await res.json();
        if (json.data?.product) {
          setProductTitle(json.data.product.title);
          setCurrentTags(json.data.product.tags || []);
        }
      } catch (err) {
        console.error("Error fetching product:", err);
      }
    })();
  }, [productId]);

  const handleAddTag = async () => {
    if (!newTag.trim() || !productId) return;
    setLoading(true);
    setStatusMessage("");

    try {
      const mutation = {
        query: `mutation tagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) {
            node {
              id
            }
            userErrors {
              message
            }
          }
        }`,
        variables: {
          id: productId,
          tags: newTag.split(",").map((t) => t.trim()).filter(Boolean),
        },
      };

      const res = await fetch("shopify:admin/api/graphql.json", {
        method: "POST",
        body: JSON.stringify(mutation),
      });

      const json = await res.json();
      if (json.data?.tagsAdd?.userErrors?.length > 0) {
        setStatusMessage(`Error: ${json.data.tagsAdd.userErrors[0].message}`);
      } else {
        setStatusMessage("Tag added successfully!");
        setNewTag("");
        setTimeout(() => {
          close();
        }, 1000);
      }
    } catch (err) {
      setStatusMessage("Failed to apply tag.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <s-admin-action heading="🏷️ Quick Tag Manager" loading={loading}>
      <s-stack direction="block" gap="base">
        <s-box padding="base" background="subdued" borderRadius="base">
          <s-text type="strong">{productTitle || "Loading product..."}</s-text>
        </s-box>

        <s-text>Current Tags: {currentTags.length > 0 ? currentTags.join(", ") : "None"}</s-text>

        <s-text-field
          label="Add Tag(s) (comma-separated)"
          placeholder="e.g. VIP, FlashSale, Summer2026"
          value={newTag}
          onInput={(e) => setNewTag(e.target.value)}
        />

        {statusMessage && (
          <s-banner tone={statusMessage.startsWith("Error") ? "critical" : "success"}>
            {statusMessage}
          </s-banner>
        )}
      </s-stack>

      <s-button
        slot="primary-action"
        variant="primary"
        onClick={handleAddTag}
        disabled={!newTag.trim() || loading}
      >
        Apply Tag
      </s-button>
      <s-button slot="secondary-actions" onClick={() => close()}>
        Cancel
      </s-button>
    </s-admin-action>
  );
}