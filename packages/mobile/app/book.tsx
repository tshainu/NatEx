import { RoleGate } from "../components/natex/role-gate";
import TransportBookScreen from "../components/natex/transport-book-screen";

export default function BookScreen() {
  return (
    <RoleGate allow={["transport"]}>
      <TransportBookScreen />
    </RoleGate>
  );
}
