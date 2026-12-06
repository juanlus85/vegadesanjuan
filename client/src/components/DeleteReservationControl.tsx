import { useState } from 'react';

type Props = { orderId: string; disabled: boolean; hasPayment?: boolean; onDelete: () => void };

/** Dos pasos visibles, sin diálogos del navegador que puedan interrumpir la sesión. */
export default function DeleteReservationControl({ orderId, disabled, hasPayment = false, onDelete }: Props) {
  const [step, setStep] = useState<0 | 1 | 2>(0);
  return <div style={{ marginTop: 24 }}>
    {step === 0 ? <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={disabled} onClick={() => setStep(1)}>Eliminar reserva</button> :
      <div className="pv-notice pv-notice--error" role="alert" style={{ display: 'block' }}>
        {step === 1 ? <>
          <strong>¿Eliminar la reserva #{orderId}?</strong>
          <p>Se borrarán definitivamente sus datos y justificantes. No se devolverá ningún pago automáticamente y no se pueden retirar los correos ya enviados.</p>
          {hasPayment && <p>También se borrará el registro del pago y su referencia dejará de impedir que se registre de nuevo. Comprueba el extracto antes de continuar.</p>}
          <div className="pv-actions"><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={disabled} onClick={() => setStep(2)}>Sí, continuar</button><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={disabled} onClick={() => setStep(0)}>No, conservar</button></div>
        </> : <>
          <strong>Confirmación final</strong>
          <p>¿Confirmas que quieres eliminar definitivamente la reserva #{orderId}? Esta acción no se puede deshacer.</p>
          <div className="pv-actions"><button type="button" className="pv-btn pv-btn--small pv-btn--primary" disabled={disabled} onClick={() => { setStep(0); onDelete(); }}>Eliminar definitivamente</button><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={disabled} onClick={() => setStep(0)}>No, conservar</button></div>
        </>}
      </div>}
  </div>;
}
