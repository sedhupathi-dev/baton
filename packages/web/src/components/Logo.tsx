import logo from "../assets/logo.svg";

/** Baton's mark (the same file as the favicon) and its name, ending in an orange dot. */
export function Logo() {
  return (
    <>
      <img className="brand-mark" src={logo} alt="" width={26} height={26} />
      <span className="brand-name">
        Baton
        <span className="brand-dot" aria-hidden="true" />
      </span>
    </>
  );
}
