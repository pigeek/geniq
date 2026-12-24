import { useEffect, useState } from "react";
import { howToSave, type Saving } from "../generator/browser";

/** How this browser saves generated files, or null for the moment it takes to find out. */
export function useSaving(): Saving | null {
  const [saving, setSaving] = useState<Saving | null>(null);
  useEffect(() => {
    let current = true;
    void howToSave().then((found) => current && setSaving(found));
    return () => {
      current = false;
    };
  }, []);
  return saving;
}
