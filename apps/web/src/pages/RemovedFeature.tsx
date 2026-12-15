import { A } from "@solidjs/router";
import "./PageEmpty.css";
import "./RemovedFeature.css";

export function RemovedFeature() {
  return (
    <section class="page-empty removed-feature">
      <h1>This feature was removed</h1>
      <p>This bookmark points to a retired Yoplai feature.</p>
      <A href="/">Go home</A>
    </section>
  );
}
