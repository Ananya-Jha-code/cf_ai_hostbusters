// Before anything that parses with Zod: no eval probe under the CSP.
import "./ui/zod-config";
import "./styles.css";
import { createRoot } from "react-dom/client";
import App from "./app";

const root = createRoot(document.getElementById("root")!);
root.render(<App />);
