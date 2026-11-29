import { useRef, useState } from 'react';
import './RegistrationAddress.css';

export const URBANIZATIONS = [
  'Real de Valdomina',
  'Valparaíso',
  'Valparaiso Hills',
  'Jardines de Valparaíso',
  'Residencial Europa',
  'Pórtico de Simón Verde',
  'Célere San Juan',
] as const;

export const STREETS = ['Venecia', 'Munich', 'Mónaco', 'Av. Europa', 'Londres', 'Madrid', 'París'] as const;
export const BLOCKS = Array.from({ length: 16 }, (_, index) => String(index + 1));
export const FLOORS = ['Bajo', 'Primero', 'Segundo', 'Tercero', 'Ático'] as const;
export const LETTERS = ['A', 'B', 'C', 'D'] as const;

const NUMBER_MAX_LENGTH = 20;
const REAL_DE_VALDOMINA = 'Real de Valdomina';

export type AddressFields = {
  urbanization: string;
  street: string;
  number: string;
  block: string;
  floor: string;
  letter: string;
};

export const EMPTY_ADDRESS_FIELDS: AddressFields = {
  urbanization: '', street: '', number: '', block: '', floor: '', letter: '',
};

/** Al cambiar de conjunto, los datos de vivienda del conjunto anterior ya no aplican. */
export function updateAddressFields(fields: AddressFields, field: keyof AddressFields, value: string): AddressFields {
  const next = { ...fields, [field]: field === 'number' ? value.slice(0, NUMBER_MAX_LENGTH) : value };
  if (field === 'urbanization' && value !== fields.urbanization) {
    next.block = '';
    next.floor = '';
    next.letter = '';
  }
  return next;
}

/** Solo se entrega una dirección persistible cuando están todos los datos obligatorios. */
export function composeAddress(fields: AddressFields): string {
  if (!(URBANIZATIONS as readonly string[]).includes(fields.urbanization) ||
      !(STREETS as readonly string[]).includes(fields.street)) return '';

  const isApartment = fields.urbanization !== REAL_DE_VALDOMINA;
  if (isApartment && ((fields.block && !BLOCKS.includes(fields.block)) ||
      (fields.floor && !(FLOORS as readonly string[]).includes(fields.floor)) ||
      (fields.letter && !(LETTERS as readonly string[]).includes(fields.letter)))) return '';

  // El número es opcional: no añadimos nada si no se ha indicado.
  const number = fields.number.slice(0, NUMBER_MAX_LENGTH).trim().replace(/\s+/g, ' ');
  const parts = [fields.street + (number ? `, n.º ${number}` : ''), fields.urbanization];
  if (isApartment) {
    if (fields.block) parts.push(`bloque ${fields.block}`);
    if (fields.floor) parts.push(`piso ${fields.floor}`);
    if (fields.letter) parts.push(`letra ${fields.letter}`);
  }
  return parts.join(', ');
}

export type RegistrationAddressProps = {
  /** Cadena completa, o cadena vacía mientras no se hayan completado los campos obligatorios. */
  onChange: (address: string) => void;
};

export default function RegistrationAddress({ onChange }: RegistrationAddressProps) {
  const [fields, setFields] = useState<AddressFields>({ ...EMPTY_ADDRESS_FIELDS });
  const fieldsRef = useRef(fields);

  function change(field: keyof AddressFields, value: string) {
    const next = updateAddressFields(fieldsRef.current, field, value);
    fieldsRef.current = next;
    setFields(next);
    onChange(composeAddress(next));
  }

  const needsApartment = Boolean(fields.urbanization && fields.urbanization !== REAL_DE_VALDOMINA);

  return <fieldset className="registration-address">
    <legend>Dirección de la vivienda</legend>
    <div className="registration-address__fields">
      <label>Urbanización/Conjunto *
        <select required value={fields.urbanization} onChange={event => change('urbanization', event.target.value)}>
          <option value="">Selecciona una urbanización o conjunto</option>
          {URBANIZATIONS.map(option => <option key={option} value={option}>{option}</option>)}
        </select>
      </label>
      <div className="registration-address__row">
        <label>Calle *
          <select required value={fields.street} onChange={event => change('street', event.target.value)}>
            <option value="">Selecciona una calle</option>
          {STREETS.map(option => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <label><span>Número de calle <span className="registration-address__optional">(opcional)</span></span>
          <input type="text" maxLength={NUMBER_MAX_LENGTH} value={fields.number} onChange={event => change('number', event.target.value)} />
        </label>
      </div>
      {needsApartment && <div className="registration-address__apartment">
        <label><span>Bloque <span className="registration-address__optional">(opcional)</span></span>
          <select value={fields.block} onChange={event => change('block', event.target.value)}>
            <option value="">Selecciona un bloque</option>
            {BLOCKS.map(option => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <label><span>Piso <span className="registration-address__optional">(opcional)</span></span>
          <select value={fields.floor} onChange={event => change('floor', event.target.value)}>
            <option value="">Selecciona un piso</option>
            {FLOORS.map(option => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <label><span>Letra <span className="registration-address__optional">(opcional)</span></span>
          <select value={fields.letter} onChange={event => change('letter', event.target.value)}>
            <option value="">Selecciona una letra</option>
            {LETTERS.map(option => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
      </div>}
    </div>
  </fieldset>;
}
