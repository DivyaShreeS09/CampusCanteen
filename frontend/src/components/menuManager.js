"use client";

import { useEffect, useMemo, useState } from "react";
import { Notice, PageHead, Skeletons, Dialog, Field } from "@/components/ui";
import { FoodFrame, MenuImage } from "@/components/menu/foodCard";
import { SearchField, SectionChips } from "@/components/menu/filters";
import { api } from "@/lib/api";
import { usePoll } from "@/lib/poll";
import { counterName } from "@/lib/brand";
import { DIET_LABEL, GROUPS, GROUP_LABEL, dietOf, filterMenu, groupOf, hasSections } from "@/lib/menu";

// `diet` starts empty on purpose: staff record it, nothing is assumed.
const EMPTY = { name: "", price: "", diet: "", group: "", image: "", description: "", availableAt: { MAIN: true, SCAS: true } };
const sectionName = (key) => (key === "other" ? "Other" : GROUP_LABEL[key]);
const PHOTO = /^(\/(?![/\\])|https:\/\/).+/;

/** What "Automatic" would choose for what is being typed. The server holds the rules. */
function useSuggestion(editing) {
  const [answer, setAnswer] = useState({ query: "", group: "" });
  const name = editing?.name.trim() || "";
  const query = name
    ? new URLSearchParams({ name, description: editing.description.trim(), ...(editing.category ? { category: editing.category } : {}) }).toString()
    : "";
  useEffect(() => {
    if (!query) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api(`/api/menu/suggest?${query}`, { signal: controller.signal })
        .then(({ group }) => setAnswer({ query, group }))
        .catch(() => {}); // saving works without the preview
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query]);
  return query && answer.query === query ? answer.group : "";
}

export default function MenuManager({ user }) {
  const [group, setGroup] = useState("all");
  const [search, setSearch] = useState("");
  const [archived, setArchived] = useState(false);
  const [items, setItems] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(null); // null | { id?, ...form }
  const [formError, setFormError] = useState("");

  const suggested = useSuggestion(editing);
  const may = user.permissions.includes("menu:manage");
  const both = user.canteens.length === 2; // shared fields affect both canteens

  const load = usePoll(async (signal) => {
    setItems(await api(`/api/menu/all?archived=${archived}`, { signal }));
  }, 0, `menu:${archived}`);

  const visible = useMemo(() => filterMenu(items || [], { group, search }), [items, group, search]);

  /** The screen changes only after the server confirms. */
  async function change(key, path, body, method = "PATCH") {
    setBusy(key);
    setError("");
    try {
      const saved = await api(path, { method, body });
      setItems((list) => (saved.archived !== archived ? list.filter((i) => i._id !== saved._id) : list.map((i) => (i._id === saved._id ? saved : i))));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function save(e) {
    e.preventDefault();
    setFormError("");
    const { id, availableAt, name, price, group: chosen, diet, image, description } = editing;
    // The older `category` is only sent as a hint for the suggestion, never saved back.
    const body = { name, price: Number(price), group: chosen || null, ...(diet ? { diet } : {}), image, description };
    setBusy("save");
    try {
      await api(id ? `/api/menu/${id}` : "/api/menu", { method: id ? "PUT" : "POST", body: id ? body : { ...body, availableAt } });
      setEditing(null);
      load.refresh();
    } catch (err) {
      setFormError(err.message);
    } finally {
      setBusy("");
    }
  }

  function setStock(item, canteen) {
    const answer = window.prompt(`Food stock for ${item.name} at ${counterName(canteen)}. Leave empty to stop tracking.`, item.stock[canteen] ?? "");
    if (answer === null) return;
    const stock = answer.trim() === "" ? null : Number(answer);
    if (stock !== null && (!Number.isInteger(stock) || stock < 0)) return setError("Stock must be a whole number.");
    change(`${item._id}-stock`, `/api/menu/${item._id}/stock`, { canteen, stock });
  }

  const field = (key) => (e) => setEditing((f) => ({ ...f, [key]: e.target.value }));

  const toggle = (item, scope, on, allowed) => (
    <button key={scope} type="button" aria-pressed={on} disabled={!may || !allowed || busy === `${item._id}-${scope}`}
      className={`btn btn-small ${on ? "toggleOn" : "toggleOff"}`}
      onClick={() => change(`${item._id}-${scope}`, `/api/menu/${item._id}/availability`, { canteen: scope, available: !(scope === "ALL" ? item.available : item.availableAt[scope]) })}>
      {busy === `${item._id}-${scope}` ? "…" : `${scope === "ALL" ? "All" : counterName(scope)}: ${on ? "ON" : "OFF"}`}
    </button>
  );

  const card = (item) => (
    <FoodFrame key={item._id} item={item} className={item.available ? "" : "soldOut"}
      note={hasSections([item]) ? `${sectionName(groupOf(item))}${item.group ? "" : " (automatic)"}` : null}>
        <div className="foodControls">
          {!item.archived && (
            <div className="row">
              <span className="controlLabel">On sale</span>
              {["MAIN", "SCAS"].map((c) => toggle(item, c, item.available && item.availableAt[c], user.canteens.includes(c)))}
              {toggle(item, "ALL", item.available, both)}
            </div>
          )}
          {!item.archived && (
            <div className="row">
              <span className="controlLabel">Stock</span>
              {user.canteens.map((c) => (
                <button key={c} type="button" className="btn btn-small" disabled={!may} onClick={() => setStock(item, c)}>
                  {counterName(c)} stock: {item.stock[c] ?? "untracked"}
                </button>
              ))}
            </div>
          )}
          <div className="row">
            {!item.archived && (
              <button type="button" className="btn btn-small" disabled={!may || !both}
                onClick={() => { setFormError(""); setEditing({ id: item._id, name: item.name, price: String(item.price), diet: dietOf(item) || "", category: item.category, group: item.group || "", image: item.image, description: item.description }); }}>
                Edit
              </button>
            )}
            <button type="button" className="btn btn-small" disabled={!may || !both || busy === `${item._id}-archive`}
              onClick={() => (item.archived || window.confirm(`Archive ${item.name}? Past orders keep it.`)) && change(`${item._id}-archive`, `/api/menu/${item._id}/archive`, { archived: !item.archived })}>
              {item.archived ? "Restore" : "Archive"}
            </button>
          </div>
        </div>
    </FoodFrame>
  );

  return (
    <>
      <PageHead kicker="Staff management" title="Menu Management" sub="Toggle availability, track food stock, add, edit or archive items.">
        <button type="button" className="btn" aria-pressed={archived} onClick={() => { setItems(null); setArchived(!archived); }}>
          {archived ? "Show current items" : "Show archived"}
        </button>
        <button type="button" className="btn btn-primary" disabled={!may || !both} onClick={() => { setFormError(""); setEditing(EMPTY); }}>+ Add Item</button>
      </PageHead>
      {!may && <Notice tone="info">You can view the menu but not change it.</Notice>}
      {items?.length > 0 && items[0].suggestedGroup === undefined && (
        <Notice tone="warning">The server is older than this screen, so menu categories cannot be saved. Restart or update the server.</Notice>
      )}

      <div className="menuToolbar">
        <SearchField value={search} onChange={setSearch} />
        <SectionChips items={items || []} group={group} onGroup={setGroup} />
      </div>
      <Notice>{error || load.error?.message}</Notice>
      {items === null && !load.error && <Skeletons count={3} height={220} />}
      {items !== null && (visible.length ? <div className="foodGrid">{visible.map(card)}</div> : (
        <div className="emptyState">
          <h3>No items found</h3>
          <p>{archived ? "Nothing is archived." : "Change the search or add an item using the button above."}</p>
        </div>
      ))}

      {editing && (
        <Dialog title={editing.id ? "Edit Item" : "Add New Item"} onClose={() => setEditing(null)}>
          <form className="formStack" onSubmit={save}>
            <Field label="Item name"><input required maxLength={80} value={editing.name} onChange={field("name")} /></Field>
            <div className="formGrid">
              <Field label="Price (₹)"><input type="number" required min="1" step="0.01" value={editing.price} onChange={field("price")} /></Field>
              <Field label="Menu category" hint={editing.group ? "Chosen by you." : "Automatic follows the item's name."}>
                <select value={editing.group} onChange={field("group")}>
                  <option value="">Automatic{suggested ? ` — ${sectionName(suggested)}` : ""}</option>
                  {GROUPS.map(([key]) => <option key={key} value={key}>{sectionName(key)}</option>)}
                </select>
              </Field>
            </div>
            <fieldset className="dietChoice">
              <legend>Dietary type</legend>
              {Object.entries(DIET_LABEL).map(([key, label]) => (
                <label key={key}>
                  <input type="radio" name="diet" value={key} required={!editing.id} checked={editing.diet === key} onChange={field("diet")} />
                  <span className={`dietMark ${key}`} aria-hidden="true" />
                  {label}
                </label>
              ))}
              {editing.id && !editing.diet && <small>Not recorded yet. Choose one to show a mark to customers.</small>}
            </fieldset>
            <div className="photoField">
              <MenuImage item={{ name: editing.name || "this item", image: PHOTO.test(editing.image) ? editing.image : "" }} />
              <Field label="Image path or https URL"><input maxLength={500} placeholder="/menu/item.png" value={editing.image} onChange={field("image")} /></Field>
            </div>
            <Field label="Description"><textarea rows={2} maxLength={300} value={editing.description} onChange={field("description")} /></Field>
            {!editing.id && (
              <div className="checkRow">
                {["MAIN", "SCAS"].map((c) => (
                  <label key={c}>
                    <input type="checkbox" checked={editing.availableAt[c]} onChange={(e) => setEditing((f) => ({ ...f, availableAt: { ...f.availableAt, [c]: e.target.checked } }))} />
                    {counterName(c)}
                  </label>
                ))}
              </div>
            )}
            <Notice>{formError}</Notice>
            <button className="btn btn-primary" disabled={busy === "save"}>{busy === "save" ? "Saving…" : editing.id ? "Save Changes" : "Add Item"}</button>
          </form>
        </Dialog>
      )}
    </>
  );
}
