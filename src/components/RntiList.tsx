import { useState } from "react";

/** RNTIs typed one after another. What is not a number is left out. */
export function RntiList({ rntis, onChange }: { rntis: number[]; onChange: (rntis: number[]) => void }) {
  // The text is kept as typed, so that a comma does not vanish under the cursor.
  const [text, setText] = useState(rntis.join(", "));
  return (
    <input
      value={text}
      placeholder="e.g. 2, 3"
      onChange={(e) => {
        setText(e.target.value);
        onChange([...new Set(e.target.value.split(/[\s,]+/).filter((x) => /^\d+$/.test(x)).map(Number))]);
      }}
    />
  );
}
