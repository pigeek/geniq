import { useRef, useState, type InputHTMLAttributes } from "react";

/**
 * A number that one types digit by digit. On the way to 12 there is a 1, which may be out of range and would come back
 * as something else, so what is typed counts once the field is left or Enter is pressed. The arrows count at once.
 */
export function NumberField({
  value,
  onChange,
  blank,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> & {
  value: number | "";
  /** Never with a blank field, unless that means something. */
  onChange: (text: string) => void;
  blank?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const typing = useRef(false);
  const done = () => {
    if (draft === null) return;
    setDraft(null);
    if (draft !== String(value) && (blank || draft !== "")) onChange(draft);
  };
  return (
    <input
      {...rest}
      type="number"
      value={draft ?? value}
      onKeyDown={(e) => {
        typing.current = e.key.length === 1 || e.key === "Backspace" || e.key === "Delete";
        if (e.key === "Enter") done();
        if (e.key === "Escape") setDraft(null);
      }}
      onPaste={() => (typing.current = true)}
      onPointerDown={() => (typing.current = false)}
      onChange={(e) => {
        if (typing.current) return setDraft(e.target.value);
        setDraft(null);
        if (blank || e.target.value !== "") onChange(e.target.value);
      }}
      onBlur={done}
    />
  );
}
