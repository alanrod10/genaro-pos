"""Router para consulta y administración de catálogo de productos."""
import logging
from typing import Any, List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status
from api.dependencies import (
    AuthenticatedUser,
    get_current_user,
    get_db_connection,
    require_admin_or_socio,
)
from api.schemas import (
    CatalogoResponse,
    ProductoCatalogo,
    ProductoCreateIn,
    ProductoDeleteOut,
    ProductoProveedorCreateIn,
    ProductoProveedorOut,
    ProductoProveedorUpdateIn,
    ProductoStatusIn,
    ProductoUpdateIn,
)
from db.catalog import (
    ErrorAccesoCatalogoTurso,
    cargar_catalogo_turso_filas,
    eliminar_producto_inteligente_turso,
)
from db.readiness import ErrorEsquemaNoPreparado
from db.admin_catalog import (
    ErrorAdminCatalogo,
    ErrorDuplicadoProducto,
    ErrorValidacionProducto,
    ProductoNoEncontrado,
    ProveedorProductoNoEncontrado,
    activar_proveedor_producto_turso,
    actualizar_proveedor_producto_turso,
    cambiar_estado_producto_turso,
    crear_producto_turso,
    editar_producto_turso,
    eliminar_proveedor_producto_turso,
    listar_productos_admin_turso,
    listar_proveedores_producto_turso,
    obtener_producto_por_id_turso,
    upsert_proveedor_producto_turso,
)

logger = logging.getLogger(__name__)

router = APIRouter()


@router.get("", response_model=CatalogoResponse)
@router.get("/", response_model=CatalogoResponse, include_in_schema=False)
def get_catalog(
    include_inactive: bool = Query(
        default=False,
        description="Si es True, incluye productos activos e inactivos (para administración)",
    ),
    conn: Optional[Any] = Depends(get_db_connection),
) -> CatalogoResponse:
    """Retorna los productos del catálogo mediante el adaptador Turso."""
    try:
        if include_inactive:
            filas = listar_productos_admin_turso(conn=conn)
        else:
            filas = cargar_catalogo_turso_filas(conn=conn)
        productos = [ProductoCatalogo.from_adapter_dict(f) for f in filas]
        return CatalogoResponse(total=len(productos), productos=productos)
    except ErrorAccesoCatalogoTurso as e:
        logger.error("Error al acceder al catálogo Turso: %s", e)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Servicio de catálogo temporalmente no disponible.",
        ) from e
    except Exception as e:
        if "no such table" in str(e).lower():
            logger.warning("Tabla 'productos' no encontrada en la base de datos: %s", e)
            return CatalogoResponse(total=0, productos=[])
        logger.error("Error inesperado en endpoint de catálogo: %s", e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al consultar el catálogo.",
        ) from e


@router.post("", response_model=ProductoCatalogo, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=ProductoCatalogo, status_code=status.HTTP_201_CREATED, include_in_schema=False)
def create_product(
    payload: ProductoCreateIn,
    current_user: AuthenticatedUser = Depends(get_current_user),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoCatalogo:
    """Crea un nuevo producto en el catálogo con precio único y registro de auditoría."""
    try:
        res = crear_producto_turso(payload.model_dump(), actor=current_user.username, conn=conn)
        return ProductoCatalogo.from_adapter_dict(res)
    except ErrorDuplicadoProducto as e:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(e),
        ) from e
    except ErrorValidacionProducto as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        ) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error("Error en administración de catálogo al crear producto: %s", e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al crear el producto.",
        ) from e


@router.patch("/{id_producto}", response_model=ProductoCatalogo)
@router.patch("/{id_producto}/", response_model=ProductoCatalogo, include_in_schema=False)
def update_product(
    id_producto: int,
    payload: ProductoUpdateIn,
    current_user: AuthenticatedUser = Depends(get_current_user),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoCatalogo:
    """Actualiza granularmente campos de un producto por su ID."""
    raw_dump = payload.model_dump(exclude_unset=True)
    cambios = {
        k: v
        for k, v in raw_dump.items()
        if v is not None or k == "costo_promo"
    }
    if not cambios:
        # Sin modificaciones
        from db.admin_catalog import obtener_producto_por_id_turso
        p = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not p:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"No se encontró el producto con ID {id_producto}.",
            )
        return ProductoCatalogo.from_adapter_dict(p)

    try:
        res = editar_producto_turso(id_producto, cambios, actor=current_user.username, conn=conn)
        return ProductoCatalogo.from_adapter_dict(res)
    except ProductoNoEncontrado as e:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        ) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorDuplicadoProducto as e:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(e),
        ) from e
    except ErrorValidacionProducto as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        ) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error("Error al actualizar producto ID %d: %s", id_producto, e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al actualizar el producto.",
        ) from e


@router.patch("/{id_producto}/status", response_model=ProductoCatalogo)
@router.patch("/{id_producto}/status/", response_model=ProductoCatalogo, include_in_schema=False)
def update_product_status(
    id_producto: int,
    payload: ProductoStatusIn,
    current_user: AuthenticatedUser = Depends(get_current_user),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoCatalogo:
    """Activa o desactiva lógicamente un producto sin eliminarlo físicamente."""
    try:
        res = cambiar_estado_producto_turso(id_producto, activo=payload.activo, actor=current_user.username, conn=conn)
        return ProductoCatalogo.from_adapter_dict(res)
    except ProductoNoEncontrado as e:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        ) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error("Error al cambiar estado del producto ID %d: %s", id_producto, e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al cambiar el estado del producto.",
        ) from e


@router.delete("/{id_producto}", response_model=ProductoDeleteOut)
@router.delete("/{id_producto}/", response_model=ProductoDeleteOut, include_in_schema=False)
def delete_product(
    id_producto: int,
    current_user: AuthenticatedUser = Depends(get_current_user),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoDeleteOut:
    """Elimina un producto mediante Smart Delete (borrado físico si no tiene ventas, baja lógica si tiene ventas)."""
    try:
        res = eliminar_producto_inteligente_turso(
            id_producto, conn=conn, actor=current_user.username
        )
        return ProductoDeleteOut(**res)
    except ProductoNoEncontrado as e:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        ) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error("Error al eliminar producto ID %d: %s", id_producto, e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al eliminar el producto.",
        ) from e


@router.get("/{id_producto}", response_model=ProductoCatalogo)
@router.get("/{id_producto}/", response_model=ProductoCatalogo, include_in_schema=False)
def get_product_by_id(
    id_producto: int,
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoCatalogo:
    """Retorna un producto puntual del catálogo con fechas de actualización y sus preventistas."""
    try:
        prod = obtener_producto_por_id_turso(id_producto, conn=conn)
        if not prod:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"No se encontró el producto con ID {id_producto}.",
            )
        return ProductoCatalogo.from_adapter_dict(prod)
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Error al consultar producto ID %d: %s", id_producto, e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al consultar el producto.",
        ) from e


@router.get("/{id_producto}/suppliers", response_model=List[ProductoProveedorOut])
@router.get("/{id_producto}/suppliers/", response_model=List[ProductoProveedorOut], include_in_schema=False)
def get_product_suppliers(
    id_producto: int,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> List[ProductoProveedorOut]:
    """Lista las cotizaciones de preventistas asociadas a un producto (solo admin)."""
    try:
        filas = listar_proveedores_producto_turso(id_producto, conn=conn)
        return [ProductoProveedorOut(**f) for f in filas]
    except ProductoNoEncontrado as e:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(e)) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error("Error al listar preventistas del producto ID %d: %s", id_producto, e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al listar los preventistas del producto.",
        ) from e


@router.post("/{id_producto}/suppliers", response_model=ProductoCatalogo)
@router.post("/{id_producto}/suppliers/", response_model=ProductoCatalogo, include_in_schema=False)
def upsert_product_supplier(
    id_producto: int,
    payload: ProductoProveedorCreateIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoCatalogo:
    """Agrega o actualiza (upsert case-insensitive) una cotización de preventista y recalcula el más barato."""
    try:
        datos = payload.model_dump(exclude_unset=True)
        res = upsert_proveedor_producto_turso(
            id_producto, datos, conn=conn, actor=current_user.username
        )
        return ProductoCatalogo.from_adapter_dict(res)
    except ProductoNoEncontrado as e:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(e)) from e
    except ErrorValidacionProducto as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error("Error al guardar preventista en producto ID %d: %s", id_producto, e)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al guardar el preventista del producto.",
        ) from e


@router.post(
    "/{id_producto}/suppliers/{supplier_id}/activate",
    response_model=ProductoCatalogo,
)
@router.post(
    "/{id_producto}/suppliers/{supplier_id}/activate/",
    response_model=ProductoCatalogo,
    include_in_schema=False,
)
def activate_product_supplier(
    id_producto: int,
    supplier_id: int,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoCatalogo:
    """Marca un preventista específico como único activo (es_principal = 1) y sincroniza el producto."""
    try:
        res = activar_proveedor_producto_turso(
            id_producto, supplier_id, conn=conn, actor=current_user.username
        )
        return ProductoCatalogo.from_adapter_dict(res)
    except (ProductoNoEncontrado, ProveedorProductoNoEncontrado) as e:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(e)) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error(
            "Error al activar preventista ID %d del producto ID %d: %s",
            supplier_id,
            id_producto,
            e,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al activar el preventista del producto.",
        ) from e


@router.patch("/{id_producto}/suppliers/{supplier_id}", response_model=ProductoCatalogo)
@router.patch(
    "/{id_producto}/suppliers/{supplier_id}/",
    response_model=ProductoCatalogo,
    include_in_schema=False,
)
def update_product_supplier(
    id_producto: int,
    supplier_id: int,
    payload: ProductoProveedorUpdateIn,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoCatalogo:
    """Actualiza una cotización de preventista y recalcula automáticamente el más barato."""
    try:
        cambios = payload.model_dump(exclude_unset=True)
        res = actualizar_proveedor_producto_turso(
            id_producto, supplier_id, cambios, conn=conn, actor=current_user.username
        )
        return ProductoCatalogo.from_adapter_dict(res)
    except (ProductoNoEncontrado, ProveedorProductoNoEncontrado) as e:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(e)) from e
    except ErrorDuplicadoProducto as e:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(e)) from e
    except ErrorValidacionProducto as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e)) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error(
            "Error al editar preventista ID %d del producto ID %d: %s",
            supplier_id,
            id_producto,
            e,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al editar el preventista del producto.",
        ) from e


@router.delete("/{id_producto}/suppliers/{supplier_id}", response_model=ProductoCatalogo)
@router.delete(
    "/{id_producto}/suppliers/{supplier_id}/",
    response_model=ProductoCatalogo,
    include_in_schema=False,
)
def delete_product_supplier(
    id_producto: int,
    supplier_id: int,
    current_user: AuthenticatedUser = Depends(require_admin_or_socio),
    conn: Optional[Any] = Depends(get_db_connection),
) -> ProductoCatalogo:
    """Elimina una cotización de preventista y recalcula el más barato si quedan otras."""
    try:
        res = eliminar_proveedor_producto_turso(
            id_producto, supplier_id, conn=conn, actor=current_user.username
        )
        return ProductoCatalogo.from_adapter_dict(res)
    except (ProductoNoEncontrado, ProveedorProductoNoEncontrado) as e:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(e)) from e
    except ErrorEsquemaNoPreparado as e:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SCHEMA_NOT_READY: {str(e)}",
        ) from e
    except ErrorAdminCatalogo as e:
        logger.error(
            "Error al eliminar preventista ID %d del producto ID %d: %s",
            supplier_id,
            id_producto,
            e,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Error interno al eliminar el preventista del producto.",
        ) from e

