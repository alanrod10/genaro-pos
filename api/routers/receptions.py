"""Router para Recepción de Mercadería con lectura Gemini, prorrateo, desglose y carga manual."""

import logging
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status

from api.dependencies import (
    AuthenticatedUser,
    get_db_connection,
    require_admin_or_socio,
)
from api.schemas import (
    ProveedorAliasIn,
    ProveedorAliasListOut,
    ProveedorAliasSaveOut,
    ReceptionCreateIn,
    ReceptionDeleteOut,
    ReceptionExtractIn,
    ReceptionExtractOut,
    ReceptionListOut,
    ReceptionOut,
    ReceptionSaveOut,
)
from db.admin_catalog import (
    ErrorDuplicadoProducto,
    ErrorValidacionProducto,
    ProductoNoEncontrado,
)
from db.readiness import ErrorEsquemaNoPreparado
from db.receptions import (
    ErrorExtraccionGemini,
    ErrorGeminiNoConfigurado,
    ErrorRecepcion,
    ErrorValidacionRecepcion,
    RecepcionNoEncontrada,
    eliminar_recepcion_turso,
    extraer_comprobante_recepcion,
    guardar_alias_preventista_turso,
    guardar_recepcion_turso,
    listar_aliases_preventistas_turso,
    listar_recepciones_turso,
    obtener_recepcion_por_id_turso,
)

logger = logging.getLogger(__name__)

router = APIRouter()


@router.post("/extract", response_model=ReceptionExtractOut)
@router.post("/extract/", response_model=ReceptionExtractOut, include_in_schema=False)
def extract_reception(
    payload: ReceptionExtractIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ReceptionExtractOut:
    """Extrae datos estructurados desde 1..6 fotos/PDFs de comprobantes en memoria vía Gemini Flash."""
    try:
        res = extraer_comprobante_recepcion(
            [f.model_dump() for f in payload.files],
            conn=conn,
        )
        return ReceptionExtractOut(**res)
    except ErrorValidacionRecepcion as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except ErrorGeminiNoConfigurado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)
        ) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorExtraccionGemini as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except ErrorRecepcion as exc:
        logger.error("Error en extracción de recepción: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al procesar el comprobante.",
        ) from exc


@router.post("", response_model=ReceptionSaveOut, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=ReceptionSaveOut, status_code=status.HTTP_201_CREATED, include_in_schema=False)
def create_reception(
    payload: ReceptionCreateIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ReceptionSaveOut:
    """Guarda una recepción de mercadería y sincroniza catálogo y memoria en una sola transacción."""
    try:
        res = guardar_recepcion_turso(
            payload.model_dump(),
            conn=conn,
            actor=current_user.username,
        )
        return ReceptionSaveOut(**res)
    except (ErrorValidacionRecepcion, ErrorValidacionProducto) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except ErrorDuplicadoProducto as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except ProductoNoEncontrado as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorRecepcion as exc:
        logger.error("Error al guardar recepción: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al guardar la recepción.",
        ) from exc


@router.get("", response_model=ReceptionListOut)
@router.get("/", response_model=ReceptionListOut, include_in_schema=False)
def list_receptions(
    preventista: Optional[str] = Query(default=None),
    busqueda: Optional[str] = Query(default=None),
    search: Optional[str] = Query(default=None),
    q: Optional[str] = Query(default=None),
    desde: Optional[str] = Query(default=None),
    fecha_desde: Optional[str] = Query(default=None),
    hasta: Optional[str] = Query(default=None),
    fecha_hasta: Optional[str] = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ReceptionListOut:
    """Lista el historial de recepciones con filtros por preventista, búsqueda o rango de fecha."""
    try:
        res = listar_recepciones_turso(
            conn=conn,
            preventista=preventista,
            busqueda=busqueda or search or q,
            desde=desde or fecha_desde,
            hasta=hasta or fecha_hasta,
            limit=limit,
            offset=offset,
        )
        return ReceptionListOut(**res)
    except ErrorValidacionRecepcion as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except Exception as exc:
        logger.error("Error al listar recepciones: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al consultar recepciones.",
        ) from exc


@router.get("/aliases", response_model=ProveedorAliasListOut)
@router.get("/aliases/", response_model=ProveedorAliasListOut, include_in_schema=False)
def list_reception_aliases(
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProveedorAliasListOut:
    """Lista los aliases de preventistas registrados."""
    try:
        aliases = listar_aliases_preventistas_turso(conn=conn)
        return ProveedorAliasListOut(aliases=aliases)
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc


@router.post("/aliases", response_model=ProveedorAliasSaveOut)
@router.post("/aliases/", response_model=ProveedorAliasSaveOut, include_in_schema=False)
def upsert_reception_alias(
    payload: ProveedorAliasIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProveedorAliasSaveOut:
    """Guarda o actualiza inmediatamente un alias emisor -> preventista."""
    try:
        res = guardar_alias_preventista_turso(payload.model_dump(), conn=conn)
        return ProveedorAliasSaveOut(**res)
    except ErrorValidacionRecepcion as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorRecepcion as exc:
        logger.error("Error al guardar alias de preventista: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al guardar alias de preventista.",
        ) from exc


@router.get("/{recepcion_id}", response_model=ReceptionOut)
@router.get("/{recepcion_id}/", response_model=ReceptionOut, include_in_schema=False)
def get_reception(
    recepcion_id: int,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ReceptionOut:
    """Consulta el detalle completo de una recepción con todos sus ítems."""
    res = obtener_recepcion_por_id_turso(recepcion_id, conn=conn)
    if not res:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"No se encontró la recepción con ID {recepcion_id}.",
        )
    return ReceptionOut(**res)


@router.delete("/{recepcion_id}", response_model=ReceptionDeleteOut)
@router.delete("/{recepcion_id}/", response_model=ReceptionDeleteOut, include_in_schema=False)
def delete_reception(
    recepcion_id: int,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ReceptionDeleteOut:
    """Elimina una recepción y sus ítems en cascada sin alterar catálogo ni ventas históricas."""
    try:
        res = eliminar_recepcion_turso(
            recepcion_id, conn=conn, actor=current_user.username
        )
        return ReceptionDeleteOut(**res)
    except RecepcionNoEncontrada as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorRecepcion as exc:
        logger.error("Error al eliminar recepción ID %d: %s", recepcion_id, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al eliminar la recepción.",
        ) from exc
