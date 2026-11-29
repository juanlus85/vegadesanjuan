import { useId } from 'react';
import './RegistrationHousehold.css';

export interface RegistrationHouseholdValue {
  secondAssociate: {
    enabled: boolean | null;
    name: string;
    surname: string;
    phone: string;
    email: string;
    birthDate: string;
  };
  children: { name: string; birthDate: string }[];
  comments: string;
}

export interface RegistrationHouseholdProps {
  value: RegistrationHouseholdValue;
  onChange: (value: RegistrationHouseholdValue) => void;
  /** Fecha civil de hoy en Europa/Madrid, AAAA-MM-DD; el padre debe actualizarla. */
  maxBirthDate: string;
}

export function createEmptyRegistrationHousehold(): RegistrationHouseholdValue {
  return {
    secondAssociate: { enabled: null, name: '', surname: '', phone: '', email: '', birthDate: '' },
    children: [],
    comments: '',
  };
}

const MIN_BIRTH_DATE = '1000-01-01';
const MAX_COMMENTS = 2000;

/** Comprueba una fecha civil estricta sin conversiones de zona horaria. */
function isRealCivilDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < MIN_BIRTH_DATE) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

/** Acepta vacío para fechas opcionales. maxBirthDate debe ser el día actual en Madrid. */
export function isValidOptionalHouseholdBirthDate(value: string, maxBirthDate: string): boolean {
  return isRealCivilDate(maxBirthDate) && (value === '' || (isRealCivilDate(value) && value <= maxBirthDate));
}

/**
 * Llamar al enviar con una fecha actualizada en Europa/Madrid, además de la
 * validación nativa del formulario. Devuelve el primer error o null.
 */
export function validateRegistrationHousehold(value: RegistrationHouseholdValue, maxBirthDate: string): string | null {
  if (!isRealCivilDate(maxBirthDate)) return 'No se ha podido comprobar la fecha actual.';
  const second = value.secondAssociate;
  if (second.enabled !== true && second.enabled !== false) return 'Indica si hay un segundo asociado.';
  if (!second.enabled && [second.name, second.surname, second.phone, second.email, second.birthDate].some(Boolean)) {
    return 'No pueden enviarse datos de un segundo asociado si has elegido no.';
  }
  if (second.enabled) {
    if ([second.name, second.surname, second.phone, second.email].some(field => /[\x00-\x1f\x7f-\x9f]/.test(field))) {
      return 'Los datos del segundo asociado contienen caracteres no válidos.';
    }
    if ([second.name.trim(), second.surname.trim()].filter(Boolean).join(' ').length > 160) {
      return 'El nombre completo del segundo asociado no puede superar 160 caracteres.';
    }
    const phone = second.phone.trim();
    if (phone) {
      const digits = phone.replace(/\D/g, '');
      let depth = 0;
      let balanced = true;
      for (const char of phone) {
        if (char === '(' && ++depth !== 1) balanced = false;
        if (char === ')' && --depth !== 0) balanced = false;
      }
      if (phone.length > 40 || digits.length < 7 || digits.length > 15 || !balanced || depth !== 0 || /\(\s*\)/.test(phone) || !/^\+?(?:[0-9]|\([0-9]{1,4}\))[0-9 ().-]*$/.test(phone)) {
        return 'Introduce un teléfono válido para el segundo asociado.';
      }
    }
    const email = second.email.trim();
    if (email && (email.length > 254 || !/^[^\s@<>(),;:\\"\[\]]+@[^\s@<>(),;:\\"\[\]]+\.[^\s@<>(),;:\\"\[\]]+$/u.test(email))) {
      return 'Introduce un correo válido para el segundo asociado.';
    }
    if (!isValidOptionalHouseholdBirthDate(second.birthDate, maxBirthDate)) {
      return 'La fecha de nacimiento del segundo asociado debe ser real y no futura.';
    }
  }
  if (!Array.isArray(value.children) || value.children.length > 5) return 'Indica entre 0 y 5 hijos convivientes.';
  const invalidChildName = value.children.findIndex(child => typeof child.name !== 'string' || child.name.trim().length > 160 || /[\x00-\x1f\x7f-\x9f]/.test(child.name));
  if (invalidChildName !== -1) return `El nombre del hijo o hija ${invalidChildName + 1} no es válido.`;
  const invalidChild = value.children.findIndex(child => !isValidOptionalHouseholdBirthDate(child.birthDate, maxBirthDate));
  if (invalidChild !== -1) return `La fecha de nacimiento del hijo o hija ${invalidChild + 1} debe ser real y no futura.`;
  if (value.comments.length > MAX_COMMENTS || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value.comments)) {
    return 'Los comentarios no son válidos o superan los 2000 caracteres.';
  }
  return null;
}

export default function RegistrationHousehold({ value, onChange, maxBirthDate }: RegistrationHouseholdProps) {
  const id = useId();
  const second = value.secondAssociate;
  const radioName = `second-associate-${id}`;

  function chooseSecond(enabled: boolean) {
    onChange({
      ...value,
      secondAssociate: enabled
        ? { ...second, enabled: true }
        : { enabled: false, name: '', surname: '', phone: '', email: '', birthDate: '' },
    });
  }

  function updateSecond(field: 'name' | 'surname' | 'phone' | 'email' | 'birthDate', next: string) {
    onChange({ ...value, secondAssociate: { ...second, [field]: next } });
  }

  function changeChildCount(count: number) {
    const children = value.children.slice(0, count);
    while (children.length < count) children.push({ name: '', birthDate: '' });
    onChange({ ...value, children });
  }

  function updateChild(index: number, field: 'name' | 'birthDate', next: string) {
    onChange({ ...value, children: value.children.map((child, i) => i === index ? { ...child, [field]: next } : child) });
  }

  return <section className="registration-household" aria-labelledby={`${id}-heading`}>
    <h3 id={`${id}-heading`}>Unidad familiar</h3>
    <p className="registration-household__hint">No repitas al segundo asociado ni a los hijos en la sección de otras personas: ya se añadirán a la familia.</p>

    <fieldset className="registration-household__group">
      <legend>¿Hay un segundo asociado de la misma unidad familiar? *</legend>
      <div className="registration-household__choices">
        <label className="registration-household__choice"><input type="radio" name={radioName} value="yes" required checked={second.enabled === true} onChange={() => chooseSecond(true)} /><span>Sí</span></label>
        <label className="registration-household__choice"><input type="radio" name={radioName} value="no" required checked={second.enabled === false} onChange={() => chooseSecond(false)} /><span>No</span></label>
      </div>
      {second.enabled === true && <div className="registration-household__second">
        <p className="registration-household__hint">Los datos del segundo asociado son opcionales.</p>
        <div className="registration-household__row">
          <label className="registration-household__label"><span>Nombre <span className="registration-household__optional">(opcional)</span></span><input type="text" maxLength={160} value={second.name} onChange={event => updateSecond('name', event.target.value)} /></label>
          <label className="registration-household__label"><span>Apellidos <span className="registration-household__optional">(opcional)</span></span><input type="text" maxLength={160} value={second.surname} onChange={event => updateSecond('surname', event.target.value)} /></label>
        </div>
        <div className="registration-household__row">
          <label className="registration-household__label"><span>Teléfono <span className="registration-household__optional">(opcional)</span></span><input type="tel" maxLength={40} value={second.phone} onChange={event => updateSecond('phone', event.target.value)} /></label>
          <label className="registration-household__label"><span>Correo electrónico <span className="registration-household__optional">(opcional)</span></span><input type="email" maxLength={254} value={second.email} onChange={event => updateSecond('email', event.target.value)} /></label>
        </div>
        <label className="registration-household__label"><span>Fecha de nacimiento del segundo asociado <span className="registration-household__optional">(opcional)</span></span><input type="date" min={MIN_BIRTH_DATE} max={maxBirthDate} value={second.birthDate} onChange={event => updateSecond('birthDate', event.target.value)} /></label>
      </div>}
    </fieldset>

    <div className="registration-household__children">
      <label className="registration-household__label"><span>Número de hijos convivientes *</span>
        <select required value={String(value.children.length)} onChange={event => changeChildCount(Number(event.target.value))}>
          {[0, 1, 2, 3, 4, 5].map(count => <option key={count} value={count}>{count}</option>)}
        </select>
      </label>
      {value.children.map((child, index) => <div className="registration-household__row" key={index}>
        <label className="registration-household__label"><span>Nombre del hijo o hija {index + 1} <span className="registration-household__optional">(opcional)</span></span>
          <input type="text" maxLength={160} value={child.name} onChange={event => updateChild(index, 'name', event.target.value)} />
        </label>
        <label className="registration-household__label"><span>Fecha de nacimiento del hijo o hija {index + 1} <span className="registration-household__optional">(opcional)</span></span>
          <input type="date" min={MIN_BIRTH_DATE} max={maxBirthDate} value={child.birthDate} onChange={event => updateChild(index, 'birthDate', event.target.value)} />
        </label>
      </div>)}
    </div>

    <label className="registration-household__label"><span>Comentarios u otra información <span className="registration-household__optional">(opcional)</span></span>
      <textarea maxLength={MAX_COMMENTS} value={value.comments} aria-describedby={`${id}-comments-hint`} onChange={event => onChange({ ...value, comments: event.target.value })} />
    </label>
    <p className="registration-household__hint registration-household__comments-hint" id={`${id}-comments-hint`}>Máximo 2000 caracteres. No incluyas datos sensibles en los comentarios.</p>
  </section>;
}
