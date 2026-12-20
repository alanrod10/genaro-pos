"""Router para gestión de Control de Stock Selectivo (opt-in, Migración 019)."""

import logging
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status

from api.dependencies import (
    AuthenticatedUser,
    get_db_connection,
    require_admin_or_socio,
)
from api.schemas import (
    StockAjusteIn,
    StockBulkConfigIn,
    StockBulkConfigOut,
    StockConteoIn,
    StockItemOut,
    StockListOut,
    StockMinimoIn,
    StockMovimientoOpOut,
    StockMovimientosListOut,
)
from db.catalog import ProductoNoEncontrado
from db.readiness import ErrorEsquemaNoPreparado
from db.stock import (
    ErrorStock,
    ErrorValidacionStock,
    actualizar_stock_minimo_turso,
    configurar_stock_masivo_turso,
    listar_movimientos_stock_turso,
    listar_stock_turso,
    registrar_ajuste_stock_turso,
    registrar_conteo_fisico_turso,
)

logger = logging.getLogger(__name__)

router = APIRouter()


@router.get("", response_model=StockListOut)
@router.get("/", response_model=StockListOut, include_in_schema=False)
def get_stock_list(
    q: Optional[str] = Query(default=None),
    categoria: Optional[str] = Query(default=None),
    proveedor: Optional[str] = Query(default=None),
    solo_alertas: bool = Query(default=False),
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> StockListOut:
    """Lista productos con controla_stock = 1 y KPIs de resumen valorizado."""
    try:
        res = listar_stock_turso(
            conn=conn,
            q=q,
            categoria=categoria,
            proveedor=proveedor,
            solo_alertas=solo_alertas,
        )
        return StockListOut(**res)
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorStock as exc:
        logger.error("Error al listar stock: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al consultar el stock.",
        ) from exc


@router.post("/config/bulk", response_model=StockBulkConfigOut)
@router.post("/config/bulk/", response_model=StockBulkConfigOut, include_in_schema=False)
def bulk_config_stock(
    payload: StockBulkConfigIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> StockBulkConfigOut:
    """Activa, configura stock inicial/mínimo o desactiva múltiples productos en un solo batch."""
    try:
        res = configurar_stock_masivo_turso(
            [item.model_dump() for item in payload.items],
            actor=current_user.username,
            conn=conn,
        )
        return StockBulkConfigOut(**res)
    except ErrorValidacionStock as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)
        ) from exc
    except ProductoNoEncontrado as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)
        ) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorStock as exc:
        logger.error("Error en configuración masiva de stock: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al configurar el stock.",
        ) from exc


@router.patch("/{producto_id}/minimo", response_model=StockItemOut)
@router.patch("/{producto_id}/minimo/", response_model=StockItemOut, include_in_schema=False)
def patch_stock_minimo(
    producto_id: int,
    payload: StockMinimoIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> StockItemOut:
    """Actualiza el stock mínimo de alerta para un producto."""
    try:
        res = actualizar_stock_minimo_turso(
            producto_id=producto_id,
            stock_minimo=payload.stock_minimo,
            actor=current_user.username,
            conn=conn,
        )
        return StockItemOut(**res)
    except ErrorValidacionStock as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)
        ) from exc
    except ProductoNoEncontrado as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)
        ) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorStock as exc:
        logger.error("Error al actualizar stock mínimo producto %d: %s", producto_id, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al actualizar el stock mínimo.",
        ) from exc


@router.post("/{producto_id}/conteo", response_model=StockMovimientoOpOut)
@router.post("/{producto_id}/conteo/", response_model=StockMovimientoOpOut, include_in_schema=False)
def post_stock_conteo(
    producto_id: int,
    payload: StockConteoIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> StockMovimientoOpOut:
    """Registra un conteo físico y ajusta stock_actual con trazabilidad en kardex."""
    try:
        res = registrar_conteo_fisico_turso(
            producto_id=producto_id,
            stock_fisico=payload.stock_fisico,
            motivo=payload.motivo,
            actor=current_user.username,
            conn=conn,
        )
        return StockMovimientoOpOut(**res)
    except ErrorValidacionStock as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)
        ) from exc
    except ProductoNoEncontrado as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)
        ) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorStock as exc:
        logger.error("Error al registrar conteo físico producto %d: %s", producto_id, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al registrar el conteo físico.",
        ) from exc


@router.post("/{producto_id}/ajuste", response_model=StockMovimientoOpOut)
@router.post("/{producto_id}/ajuste/", response_model=StockMovimientoOpOut, include_in_schema=False)
def post_stock_ajuste(
    producto_id: int,
    payload: StockAjusteIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> StockMovimientoOpOut:
    """Registra un ajuste manual (+/-) o una merma (-) sobre el stock controlado."""
    try:
        res = registrar_ajuste_stock_turso(
            producto_id=producto_id,
            cantidad_delta=payload.cantidad_delta,
            tipo=payload.tipo,
            motivo=payload.motivo,
            actor=current_user.username,
            conn=conn,
        )
        return StockMovimientoOpOut(**res)
    except ErrorValidacionStock as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)
        ) from exc
    except ProductoNoEncontrado as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)
        ) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorStock as exc:
        logger.error("Error al registrar ajuste de stock producto %d: %s", producto_id, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al registrar el ajuste de stock.",
        ) from exc


@router.get("/{producto_id}/movimientos", response_model=StockMovimientosListOut)
@router.get("/{producto_id}/movimientos/", response_model=StockMovimientosListOut, include_in_schema=False)
def get_stock_movimientos(
    producto_id: int,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> StockMovimientosListOut:
    """Devuelve el historial kardex de movimientos de stock del producto."""
    try:
        res = listar_movimientos_stock_turso(
            producto_id=producto_id,
            limit=limit,
            offset=offset,
            conn=conn,
        )
        return StockMovimientosListOut(**res)
    except ProductoNoEncontrado as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)
        ) from exc
    except ErrorEsquemaNoPreparado as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(exc)}",
        ) from exc
    except ErrorStock as exc:
        logger.error("Error al listar movimientos de stock producto %d: %s", producto_id, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al consultar el kardex de stock.",
        ) from exc
